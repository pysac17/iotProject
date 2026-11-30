# Bill of materials (one desk device)

All parts are from the CS 244P Fall 2026 kit. Prices are typical single-unit online prices (USD, approximate);
check before ordering. At volume, a custom PCB with the bare chips would cost much less.

| # | Part | Used for | Connection | Qty | Approx. price |
| --- | --- | --- | --- | --- | --- |
| 1 | ESP32 DevKit V1 (ESP32-WROOM-32) | Main board, Wi-Fi | USB 5 V | 1 | $8 |
| 2 | BMP280 breakout | Temperature | I2C 0x76 (SDA 21, SCL 22) | 1 | $3 |
| 3 | MPU-6050 breakout | Motion (restless / away) | I2C 0x68 | 1 | $3 |
| 4 | SparkFun ATECC608A breakout (Qwiic), DEV-18077 | Signs every message; private key stays in the chip | I2C 0x60 | 1 | $5-15 ([SparkFun](https://www.sparkfun.com/sparkfun-cryptographic-co-processor-breakout-atecc608a-qwiic.html)) |
| 5 | SSD1306 OLED, 128x64, SPI | Timer and state display | SPI (CS 5, DC 16, RST 17) | 1 | $6 |
| 6 | Photoresistor + 10 kOhm resistor | Desk light level | ADC | 1 | $0.50 |
| 7 | Passive buzzer | Break alerts | GPIO 27 | 1 | $1 |
| 8 | LEDs (red, yellow, green) + 220 Ohm resistors | Focus state | GPIO 2, 4, 15 | 3 | $0.50 |
| 9 | Push buttons | Start/stop session, log distraction | GPIO 32, 33 | 2 | $0.50 |
| 10 | Breadboard + jumper wires + Qwiic cable | Wiring | | 1 | $6 |
| 11 | 470 uF capacitor | Smooths the 5 V rail (fewer brownouts) | 5 V to GND | 1 | $0.30 |
| 12 | USB wall adapter, 5 V 1 A+, and cable | Power for the 72-hour test | USB | 1 | $8 |
| | **Total** | | | | **about $40-50** |

Server side: a laptop running Node.js 18+ (no extra hardware). Test equipment: a USB power meter for the current
measurements.
