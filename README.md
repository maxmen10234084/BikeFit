# BikeFit

Webseite zum Einstellen von Rennrad/Gravelbike mit der Handykamera. Läuft komplett im Browser, Videos verlassen das Gerät nicht.

- Start lokal: `python3 -m http.server` und `http://localhost:8000` öffnen (die Kamera braucht HTTPS oder localhost)
- iPad als Anzeige: `link.js` verbindet iPhone und iPad per WebRTC direkt im WLAN, zwei QR-Codes ersetzen den Vermittlungsserver
- Tests: `node --test`
- `vendor/`: MediaPipe Tasks Vision 1.5.0 und Pose Landmarker „full“ (Apache 2.0), jsQR 1.4.0 (Apache 2.0), qrcode-generator 2.0.4 (MIT)

Kein medizinisches Gerät.
