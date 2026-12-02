#pragma once
// Copy to secrets.h, fill in local values, then change WIFI_CONFIGURED to 1.
// Never commit credentials. A missing secrets.h builds but does not join Wi-Fi.
#define WIFI_CONFIGURED 0
// 1: WPA2 Enterprise / PEAP (eduroam); 0: personal WPA2 Wi-Fi.
#define WIFI_USE_ENTERPRISE 1
#define WIFI_SSID "eduroam"
#define WIFI_IDENTITY "your-ucl-id@ucl.ac.uk"
#define WIFI_USERNAME "your-ucl-id@ucl.ac.uk"
#define WIFI_PASSWORD "your-password"
// Obtain the current institutional CA PEM from UCL; never paste a private key.
// nullptr preserves the previous team's PEAP connection but does NOT validate
// the authentication server. Provision BOTH values below with UCL before using
// real credentials. Server-name matching is implemented for ESP32 core 3.3.12.
#define WIFI_CA_CERT nullptr
#define WIFI_SERVER_NAME nullptr
