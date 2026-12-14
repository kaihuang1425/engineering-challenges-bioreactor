#include <cmath>
#include <iostream>
#include <stdexcept>
#include <string>
#include "controller.h"

unsigned checks=0;
void check(bool result,const char *message) {
  ++checks; if(!result) throw std::runtime_error(message);
}
// Divider voltage that makes the firmware read `c`, inverting calibration.h's model.
uint32_t temperatureMv(float c) {
  float low=c-5, high=c+5;
  for(int i=0;i<60;++i) {
    float mid=(low+high)/2;
    float resistance=Config::R0*std::exp(Config::BETA*(1/(mid+273.15f)-1/Config::T0_K));
    (heatCelsiusFromOhms(resistance)<c?low:high)=mid;
  }
  float resistance=Config::R0*std::exp(Config::BETA*(1/((low+high)/2+273.15f)-1/Config::T0_K));
  float share=Config::THERMISTOR_TO_GND?resistance/(Config::R_SERIES+resistance):Config::R_SERIES/(Config::R_SERIES+resistance);
  return static_cast<uint32_t>(std::lround(Config::DIVIDER_SUPPLY_MV*share));
}
JsonDocument send(const std::string &body,uint32_t now) {
  uartTx.ackCount=0; uartTx.ackHead=0;
  handleCommand(body.c_str(),body.size(),uartTx,false,now);
  check(uartTx.ackCount==1,"Every tested command should produce exactly one ack");
  JsonDocument ack;
  check(!deserializeJson(ack,uartTx.acks[0],uartTx.ackLengths[0]),"Ack must be valid JSON");
  return ack;
}
std::string cmd(const std::string &id,const std::string &suffix,uint32_t deadline=6000) {
  return "{\"v\":1,\"type\":\"command\",\"id\":\""+id+"\",\"boot_id\":\"12abcdef\",\"expires_uptime_ms\":"+
    std::to_string(deadline)+","+suffix+"}";
}
void checkCode(const JsonDocument &ack,const char *expected) {
  if (!ack["code"].is<const char*>() || std::strcmp(ack["code"].as<const char*>(),expected)) {
    std::string detail; serializeJson(ack,detail); std::cerr<<"Expected "<<expected<<" at check "<<checks<<": "<<detail<<"\n";
  }
  check(ack["code"].is<const char*>() && !std::strcmp(ack["code"].as<const char*>(),expected),expected);
}
void resetProtocol() {
  uartTx=TxState{}; uartRx=RxState{};
  for(auto &entry:commandHistory) entry=CachedCommand{};
  nextHistory=0;
  strlcpy(bootId,"12abcdef",sizeof(bootId));
}
int main() {
 try {
  adcMv[Config::THERMISTOR_PIN]=temperatureMv(25);
  // pH 7 buffer voltage: above the default pH 5 target, so dosing means acid.
  const uint32_t ph7Mv=static_cast<uint32_t>(Config::PH_MV7);
  adcMv[Config::PH_SENSOR_PIN]=ph7Mv;
  controllerSetup();
  heatUpdate(0); phUpdate(0); stirUpdate(500);
  check(heatValid&&phValid&&stirValid,"Initial real-sensor test samples must be valid");
  check(pins[Config::HEATER_PIN]==0&&pins[Config::PH_ACID_PIN]==0&&pins[Config::PH_BASE_PIN]==0&&pins[Config::STIR_MOTOR_PIN]==0,"All outputs boot off");
  check(std::fabs(phFromMv(Config::PH_MV4)-4)<1e-4f&&std::fabs(phFromMv(Config::PH_MV7)-7)<1e-4f&&
        std::fabs(phFromMv(Config::PH_MV10)-10)<1e-4f,"3-point pH calibration maps each buffer to its pH");
  check(std::fabs(phFromMv((Config::PH_MV4+Config::PH_MV7)/2)-5.5f)<1e-3f&&
        std::fabs(phFromMv((Config::PH_MV7+Config::PH_MV10)/2)-8.5f)<1e-3f,"Each side of pH 7 uses its own calibration segment");
  if(!Config::HEAT_COMMISSIONED) {
    heatStart(); phStart(500); stirSetTarget(800); stirStart(500);
    check(!heatRun&&!phRun&&!stirRun,"Uncommissioned subsystems cannot start locally");
    auto ack=send(cmd("uncommissioned","\"action\":\"start\""),1000);
    checkCode(ack,"not_commissioned");
    emitTelemetry(1000);
    JsonDocument telemetry;
    check(!deserializeJson(telemetry,uartTx.telemetry,uartTx.telemetryLength),"Uncommissioned telemetry remains valid JSON");
    check(!telemetry["configured"]["heat"].as<bool>()&&telemetry["temp"].is<double>(),"Measured values continue while uncommissioned");
    check(!std::strcmp(telemetry["stir_mode"].as<const char*>(),"pi")&&telemetry["sp_rpm"].as<float>()==800,"Telemetry reports PI stirring and its applied RPM target");
    std::cout<<checks<<" default-configuration checks passed\n";
    return 0;
  }

  // Calibration model: R0 is 25 C, below the blend, so the low offset applies; the full high offset applies above it.
  check(std::fabs(heatCelsiusFromOhms(Config::R0)-(25.0f+Config::OFFSET_LOW_C))<0.01f,"Thermistor at R0 reads 25 C plus the low offset");
  {
    float r31=Config::R0*std::exp(Config::BETA*(1/(31.0f+273.15f)-1/Config::T0_K));
    check(std::fabs(heatCelsiusFromOhms(r31)-(31.0f+Config::OFFSET_HIGH_C))<0.01f,"Above the blend the high offset applies");
    float mv=temperatureMv(30.0f); heatOhm=heatOhmsFromMv(static_cast<float>(mv));
    check(std::fabs(heatCelsiusFromOhms(heatOhm)-30.0f)<0.05f,"Divider voltage round-trips to the same temperature");
  }
  // Overtemperature trips on the filtered reading, as in FinalPIControl.txt, within three samples.
  uint32_t t=1000;
  heatStart(); heatUpdate(t);
  check(heatDuty>0&&heatDuty<=Config::HEAT_MAX_DUTY,"Heater starts within real duty cap");
  adcMv[Config::THERMISTOR_PIN]=temperatureMv(40); heatUpdate(t+=1000);
  check(heatRawC>39&&heatC<30&&heatRun,"One hot sample alone does not trip the filtered cutoff");
  heatUpdate(t+=1000); heatUpdate(t+=1000);
  check((heatFaults&HEAT_OVER_TEMP)&&!heatRun&&heatDuty==0,"Sustained overtemperature latches and stops the heater within three samples");
  adcMv[Config::THERMISTOR_PIN]=temperatureMv(36); for(int i=0;i<5;++i) heatUpdate(t+=1000);
  check(heatC>Config::HEAT_RESET_BELOW_C&&heatC<Config::HEAT_CUTOFF_C&&heatFaults&&!heatRun&&!heatCanReset(),"Between the reset level and the cutoff the latch holds");
  adcMv[Config::THERMISTOR_PIN]=temperatureMv(35); for(int i=0;i<5;++i) heatUpdate(t+=1000);
  check(heatCanReset(),"Cooled valid idle heater can reset"); heatResetFaults();
  check(!heatFaults&&!heatRun,"Reset clears fault without starting output");
  // PI from FinalPIControl.txt: the integral builds only near the target and stays within 0..12 %.
  heatSetpoint=30; adcMv[Config::THERMISTOR_PIN]=temperatureMv(29.5f); for(int i=0;i<5;++i) heatUpdate(t+=1000);
  heatStart(); for(int i=0;i<400;++i) heatUpdate(t+=1000);
  check(heatIntegral>0&&heatIntegral<=Config::HEAT_INTEGRAL_MAX_PCT,"Integral builds near the target and stays within its clamp");
  check(std::fabs(heatDuty-std::min(Config::HEAT_MAX_DUTY,(Config::HEAT_KP*(30-heatC)+heatIntegral)/100))<1.0f/255,"Duty is Kp x error plus the integral");
  adcMv[Config::THERMISTOR_PIN]=temperatureMv(31.5f); for(int i=0;i<5;++i) heatUpdate(t+=1000);
  check(heatIntegral==0&&heatDuty==0&&heatRun,"Well above the target the integral is dropped and the heater rests");
  heatIdle();
  adcMv[Config::THERMISTOR_PIN]=0; heatUpdate(t+=1000);
  check(!heatValid&&(heatFaults&HEAT_SENSOR_INVALID)&&!heatCanReset(),"Open/short cannot be reset while invalid");

  // pH: the live value is the median of spread reads; dosing decides on the median of the
  // last PH_FILTER_MS of samples, waits PH_MIX_MS between doses, and never waits for stirring.
  const uint32_t S=Config::PH_START_WAIT_MS, M=Config::PH_MIX_MS, P=Config::PH_PULSE_MS, F=Config::PH_FILTER_MS;
  auto runTo=[](uint32_t from,uint32_t to){ for(uint32_t at=from;at<=to;at+=100) phUpdate(at); };
  adcSpikeEvery=3; adcSpikeMv=static_cast<uint32_t>(Config::PH_MV4);  // 1 read in 3 disturbed, motor-like
  runTo(100,F);
  check(std::fabs(phValue-7.0f)<0.05f,"Live pH: the median of spread reads ignores a disturbed minority");
  check(std::fabs(phFiltered-7.0f)<0.05f,"Dosing filter is full after PH_FILTER_MS of readings");
  adcSpikeEvery=0;
  const uint32_t s0=F+100;
  phStart(s0); phUpdate(s0); phUpdate(s0+S-1);
  check(!phAcidOn,"No pH dose before the start wait has passed");
  phUpdate(s0+S);
  check(phAcidOn&&!phBaseOn,"pH doses on the filtered reading after the start wait, without stirring");
  check(phAcidElapsed(s0+S+100)==100,"Telemetry includes actual in-progress pump time");
  phUpdate(s0+S+P);
  check(!phAcidOn&&phAcidMs==P,"A pulse ends after PH_PULSE_MS");
  check(phNextAt==s0+S+P+M,"The next dose waits PH_MIX_MS after the pulse");
  runTo(s0+S+P+100,s0+S+P+M-100); check(!phAcidOn,"No dose during the wait");
  auto nextDose=phNextAt; phStart(s0+S+P+M-50);
  check(phNextAt==nextDose&&phAcidMs==P,"Repeated start neither reschedules nor resets dose accounting");
  phUpdate(s0+S+P+M); check(phAcidOn,"The next dose follows the wait");
  const uint32_t d2=s0+S+P+M;
  phUpdate(d2+P);
  adcMv[Config::PH_SENSOR_PIN]=static_cast<uint32_t>(Config::PH_MV4); runTo(d2+P+100,d2+P+M-F);
  adcMv[Config::PH_SENSOR_PIN]=ph7Mv; runTo(d2+P+M-F+100,d2+P+M-100);
  phUpdate(d2+P+M);
  check(phAcidOn&&std::fabs(phFiltered-7.0f)<0.05f,"Only the last PH_FILTER_MS of the wait decides, not readings during or just after a dose");
  const uint32_t t0=d2+P+M+100;
  phIdle(t0); check(!phAcidOn&&phAcidMs==2*P+100,"Idle ends the active dose and records actual elapsed time");
  const uint32_t used=phAcidMs;
  phStart(t0); phUpdate(t0); phUpdate(t0+S-1); check(!phAcidOn,"Explicit idle/start waits a new start period");
  phUpdate(t0+S); check(phAcidOn,"Dosing resumes after the new start wait");
  adcMv[Config::PH_SENSOR_PIN]=0; phUpdate(t0+S+100);
  check(!phAcidOn&&!phValid&&!std::isfinite(phFiltered)&&phAcidMs==used+100,"Bad pH sample stops the pulse immediately and empties the filter");
  phUpdate(t0+S+3100);
  check((phFaults&PH_SENSOR_INVALID)&&!phRun&&!phCanReset(),"Persistent invalid pH is latched");
  adcMv[Config::PH_SENSOR_PIN]=ph7Mv; phUpdate(t0+S+3200); phResetFaults();
  check(!phFaults&&!phRun&&phAcidMs==used+100,"pH reset preserves actual lifetime dose");
  const uint32_t t1=t0+S+3300;
  runTo(t1,t1+F); check(std::isfinite(phFiltered),"The filter refills from good readings");
  phAcidMs=59900; phRun=true; phNextAt=t1+F+100; phUpdate(t1+F+100); phUpdate(t1+F+200);
  check(phAcidMs==60000&&(phFaults&PH_DOSE_LIMIT)&&!phAcidOn,"Final pulse is shortened to remaining lifetime budget");
  check(!phCanReset(),"Reset cannot renew an exhausted dose budget");
  phAcidMs=0; phAcidOn=true; phPumpStartedAt=UINT32_MAX-99; phPumpsOff(100);
  check(phAcidMs==200,"Actual pump accounting handles millis wrap");
  check(!timeReached(UINT32_MAX-50,100)&&timeReached(100,100),"Pulse deadline comparison handles wrap");

  // PI stirring from standstill: feedforward start, integral clamp, stall trip.
  // Repeated target updates must not conceal a stalled motor.
  auto pulsesFor=[](float rpm) {
    return static_cast<uint32_t>(std::lround(rpm*Config::STIR_PPR/60.0f*Config::STIR_CONTROL_MS/1000.0f));
  };
  stirSetTarget(800); stirStart(500);
  check(stirRun&&stirPwmOut==102&&stirDriveAt==500,"Stirring starts at wet-calibrated feedforward 21.5+0.1*800");
  for(uint32_t t=700;t<=2300;t+=200) { stirSetTarget(800); stirUpdate(t); }
  check(stirRun&&stirPwmOut>102,"PI raises the output while the motor is below target");
  check(stirIntegral==Config::STIR_MAX_INTEGRAL_PWM,"Integral term is clamped for anti-windup");
  stirUpdate(2500);
  check((stirFaults&STIR_STALLED)&&!stirRun&&stirPwmOut==0,"No pulses for STIR_STALL_MS while driven latches a stall");
  check(stirIntegral==0,"Stopping clears the integral term");
  check(!stirCanReset(),"Stationary signal alone cannot clear a stall");
  stirPulses=72; stirLastAcceptedPulseMs=2600; stirPulseEverSeen=true; stirUpdate(2700);
  check(stirCanReset(),"Manual shaft movement proves new pulses before reset");
  stirResetFaults(); check(!stirRun&&!stirFaults,"Stall reset does not restart motor");
  stirStart(2800);
  check(stirPwmOut==102&&stirIntegral==0,"Restart begins again from feedforward");
  stirPulses=pulsesFor(600); stirLastAcceptedPulseMs=2890; stirUpdate(2900);
  int belowTarget=stirPwmOut;
  check(stirRpm<800&&belowTarget>102,"Below target, PI adds output above feedforward");
  stirPulses=pulsesFor(1200); stirLastAcceptedPulseMs=3090; stirUpdate(3100);
  check(stirRpm>800&&stirPwmOut<belowTarget,"Above target, PI reduces output");
  check(stirMixing(3100),"Driven motor with fresh pulses counts as mixing");
  stirSetTarget(1500);
  for(uint32_t t=3300;t<=3900;t+=200) { stirPulses=1; stirLastAcceptedPulseMs=t-10; stirUpdate(t); }
  float held=stirIntegral; stirPulses=1; stirLastAcceptedPulseMs=4090; stirUpdate(4100);
  check(stirPwmOut==255&&stirIntegral==held&&held<Config::STIR_MAX_INTEGRAL_PWM,"Integral stops growing while the output is saturated high");
  stirIdle(4200);

  // Pulse age uses the ISR timestamp, not the end of its count window.
  stirFaults=0; stirValid=true; stirSetTarget(800); stirStart(5000);
  stirLastAcceptedPulseMs=5100; stirPulses=pulsesFor(800); stirUpdate(5500);
  check(stirLastPulseAt==5100&&stirMixing(5500),"Pulse window preserves actual last-pulse timestamp");
  check(!stirMixing(5601),"Mixing permission expires 500ms after the actual last pulse");
  stirUpdate(5100+Config::STIR_STALL_MS-1);
  check(stirRun&&!stirFaults,"No stall before STIR_STALL_MS after the actual last pulse");
  stirUpdate(5100+Config::STIR_STALL_MS);
  check((stirFaults&STIR_STALLED)&&!stirRun,"Stall trips STIR_STALL_MS after actual last pulse, not window end");
  stirFaults=0; stirRun=true; stirPwmOut=100; stirDriveAt=5000;
  stirLastAcceptedPulseMs=8201; stirUpdate(8200);
  check(!stirFaults&&stirRun,"ISR timestamp one millisecond newer than loop time cannot trigger a false stall");
  stirIdle(8201);
  phFaults=0; phAcidMs=0; phBaseMs=0; phRun=true; phValid=true;
  phNextAt=9000; phUpdate(9000);
  check(phAcidOn&&!stirRun,"pH doses while the stirrer is idle");
  phIdle(9100);

  resetProtocol(); heatSetpoint=33.5; phSetpoint=5;
  auto good=cmd("set1","\"action\":\"setpoints\",\"values\":{\"temp\":30,\"ph\":6}");
  auto ack=send(good,1000); checkCode(ack,"applied");
  check(heatSetpoint==30&&phSetpoint==6,"Valid multi-value update applies together");
  heatSetpoint=31; ack=send(good,8000);
  checkCode(ack,"applied"); check(heatSetpoint==31&&ack["uptime_ms"].as<uint32_t>()==1000,"Expired identical retry returns original ack without reapplication");
  ack=send(cmd("set1","\"action\":\"idle\""),1000); checkCode(ack,"id_reused");
  ack=send(cmd("atomic","\"action\":\"setpoints\",\"values\":{\"temp\":29,\"ph\":8}"),1000);
  check(!ack["ok"].as<bool>()&&heatSetpoint==31&&phSetpoint==6,"One invalid value prevents all changes");
  ack=send(cmd("rpm","\"action\":\"setpoints\",\"values\":{\"temp\":29,\"rpm\":900}"),1000);
  checkCode(ack,"applied");
  check(heatSetpoint==29&&stirSetpoint==900&&ack["applied"]["sp_rpm"].as<float>()==900,"RPM target applies together with its accompanying target");
  ack=send(cmd("temp-top","\"action\":\"setpoints\",\"values\":{\"temp\":35}"),1000);
  checkCode(ack,"applied"); check(heatSetpoint==35,"The top of the module's range, 35 C, is accepted");
  ack=send(cmd("temp-over","\"action\":\"setpoints\",\"values\":{\"temp\":35.1}"),1000);
  checkCode(ack,"invalid_value"); check(heatSetpoint==35,"A target above 35 C is refused"); heatSetpoint=29;
  ack=send(cmd("rpm-low","\"action\":\"setpoints\",\"values\":{\"temp\":30,\"rpm\":300}"),1000);
  checkCode(ack,"invalid_value"); check(heatSetpoint==29&&stirSetpoint==900,"Out-of-range RPM leaves every target unchanged");
  ack=send(cmd("pwm","\"action\":\"stir_pwm\",\"values\":{\"motor\":0.5}"),1000);
  checkCode(ack,"unsupported_mode");
  ack=send(cmd("bool","\"action\":\"stir_pwm\",\"values\":{\"motor\":true}"),1000); check(!ack["ok"].as<bool>(),"Boolean is not numeric duty");
  ack=send(cmd("string","\"action\":\"setpoints\",\"values\":{\"temp\":\"30\"}"),1000); check(!ack["ok"].as<bool>(),"Numeric strings are rejected");
  ack=send(cmd("expired","\"action\":\"idle\"",1000),1000); checkCode(ack,"expired");
  ack=send(cmd("far","\"action\":\"idle\"",12000),1000); checkCode(ack,"expired");
  auto wrongBoot=cmd("wrong","\"action\":\"idle\""); wrongBoot.replace(wrongBoot.find("12abcdef"),8,"87654321");
  ack=send(wrongBoot,1000); checkCode(ack,"wrong_boot");
  uint32_t nearWrap=UINT32_MAX-1000;
  ack=send(cmd("wrap","\"action\":\"idle\"",nearWrap+5000),nearWrap); checkCode(ack,"applied");
  ack=send(cmd("junk","\"action\":\"idle\"")+"garbage",1000); checkCode(ack,"invalid_frame");
  ack=send(cmd("second","\"action\":\"idle\"")+"{}",1000); checkCode(ack,"invalid_frame");
  ack=send(cmd("null-action","\"action\":\"idle\\u0000start\""),1000); check(!ack["ok"].as<bool>(),"Embedded NUL action cannot become idle");
  ack=send(cmd("null-key","\"action\":\"setpoints\",\"values\":{\"temp\\u0000x\":30}"),1000); check(!ack["ok"].as<bool>(),"Embedded NUL key is rejected");
  auto badVersion=cmd("bad-v","\"action\":\"idle\""); badVersion.replace(badVersion.find("\"v\":1"),5,"\"v\":true");
  ack=send(badVersion,1000); check(!ack["ok"].as<bool>(),"Boolean protocol version is rejected");
  auto badDeadline=cmd("bad-deadline","\"action\":\"idle\""); badDeadline.replace(badDeadline.find("6000"),4,"true");
  ack=send(badDeadline,1000); checkCode(ack,"invalid_expiry");

  // Exercise the actual serial framing reader and a blocked output port.
  resetProtocol(); testMillis=1000; heatRun=true;
  auto idle=cmd("frame","\"action\":\"idle\",\"target\":\"heat\"");
  Serial0.feed(idle+std::string(600,' ')+'\n');
  while(Serial0.available()) readCommands(Serial0,uartRx,uartTx,false);
  check(heatRun,"Oversized valid-looking prefix cannot execute");
  uartTx.ackCount=0; uartTx.ackHead=0;
  auto interiorCR=idle; interiorCR.insert(interiorCR.find("idle")+2,1,'\r');
  Serial0.feed(interiorCR+'\n'); while(Serial0.available()) readCommands(Serial0,uartRx,uartTx,false);
  check(heatRun,"Interior CR is rejected instead of removed");
  uartTx.ackCount=0; uartTx.ackHead=0;
  Serial0.feed(idle+"\r\n"); while(Serial0.available()) readCommands(Serial0,uartRx,uartTx,false);
  check(!heatRun,"Valid CRLF frame executes once");
  // The gateway is a Nano ESP32 too, so its reset text arrives on D0 before its first frame.
  heatRun=true; uartTx.ackCount=0; uartTx.ackHead=0;
  Serial0.feed(std::string("\xff\x00",2)+"ESP-ROM:esp32s3-20210327\r\nBuild:Mar 27 2021\r\n"
               "rst:0x1 (POWERON),boot:0x8 (SPI_FAST_FLASH_BOOT)\r\n{\"truncated\":\r\n");
  while(Serial0.available()) readCommands(Serial0,uartRx,uartTx,false);
  check(heatRun,"Gateway reset text changes nothing");
  uartTx.ackCount=0; uartTx.ackHead=0;
  Serial0.feed(cmd("after-reset","\"action\":\"idle\",\"target\":\"heat\"")+"\n");
  while(Serial0.available()) readCommands(Serial0,uartRx,uartTx,false);
  check(!heatRun,"First frame after gateway reset text executes");
  Serial0.writable=0; size_t before=uartTx.activePosition; drainTx(Serial0,uartTx);
  check(uartTx.activePosition==before,"Full serial TX returns without blocking");
  std::cout<<checks<<" commissioned-copy fault and protocol checks passed\n";
 } catch(const std::exception &error) { std::cerr<<"FAILED: "<<error.what()<<"\n"; return 1; }
}
