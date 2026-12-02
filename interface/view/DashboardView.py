"""The browser view lives in interface/web; no duplicate Python GUI is needed."""
from pathlib import Path

WEB_ROOT = Path(__file__).resolve().parents[1] / 'web'
