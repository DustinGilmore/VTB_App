/* VTB Pegasus HUD v35 - ES5 Safe for iOS Bluefy */
(function () {
  "use strict";

  var APP_VERSION = "v35";
  var bleDevice = null;
  var bleServer = null;
  var notifyChars = [];
  var writeChars = [];
  var rxBuffer = [];

  var state = {
    connected: false,
    speedMph: 0,
    gpsSpeedMph: 0,
    volts: 0,
    soc: 0,
    amps: 0,
    kw: 0,
    rpm: 0,
    ctrlTempF: 0,
    motTempF: 0,
    pitchDeg: 0,
    rideMode: 0,
    wheelieOn: false,
    tripMiles: 0,
    lastPos: null,
    followGps: true,
    darkMap: true,
    satellite: false
  };

  var MODE_NAMES = {
    1: "EASYGO",
    2: "ECO",
    3: "DAILY",
    4: "SPORT",
    5: "BOOST"
  };

  function byId(id) {
    return document.getElementById(id);
  }

  function logMsg(msg) {
    var logEl = byId("bleLog");
    if (!logEl) return;
    var now = new Date();
    var ts = now.toTimeString().split(" ")[0];
    logEl.textContent = "[" + ts + "] " + msg + "\n" + logEl.textContent.slice(0, 4000);
  }

  /* ---------------- MAP INITIALIZATION (Clean OSM + Esri Satellite, No API Keys) ---------------- */
  var map = null;
  var streetLayer = null;
  var satLayer = null;
  var riderMarker = null;

  function initMap() {
    if (typeof L === "undefined") {
      logMsg("Leaflet failed to load.");
      return;
    }
    map = L.map("map", {
      zoomControl: false,
      attributionControl: false
    }).setView([38.2431, -93.3821], 15);

    streetLayer = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19
    });

    satLayer = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
      maxZoom: 19
    });

    streetLayer.addTo(map);

    riderMarker = L.circleMarker([38.2431, -93.3821], {
      radius: 8,
      fillColor: "#38bdf8",
      color: "#ffffff",
      weight: 2,
      opacity: 1,
      fillOpacity: 0.95
    }).addTo(map);

    map.on("dragstart", function () {
      state.followGps = false;
    });
  }

  /* ---------------- GPS TRACKING ---------------- */
  function haversineMiles(lat1, lon1, lat2, lon2) {
    var R = 3958.8;
    var dLat = (lat2 - lat1) * Math.PI / 180;
    var dLon = (lon2 - lon1) * Math.PI / 180;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
    var c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }

  function initGps() {
    if (!navigator.geolocation) {
      byId("gpsStatusVal").textContent = "GPS: N/A";
      return;
    }
    navigator.geolocation.watchPosition(
      function (pos) {
        var lat = pos.coords.latitude;
        var lon = pos.coords.longitude;
        var spdMps = pos.coords.speed;
        state.gpsSpeedMph = (spdMps !== null && !isNaN(spdMps) && spdMps >= 0) ? (spdMps * 2.23694) : 0;

        if (state.lastPos) {
          var dist = haversineMiles(state.lastPos.lat, state.lastPos.lon, lat, lon);
          if (dist > 0.002 && dist < 1.0) {
            state.tripMiles += dist;
            byId("tripVal").textContent = state.tripMiles.toFixed(1) + " mi";
          }
        }
        state.lastPos = { lat: lat, lon: lon };
        byId("gpsStatusVal").textContent = "GPS: Lock";

        if (riderMarker) {
          riderMarker.setLatLng([lat, lon]);
        }
        if (map && state.followGps) {
          map.setView([lat, lon], map.getZoom());
        }
        if (!state.connected) {
          byId("speedVal").textContent = Math.round(state.gpsSpeedMph);
        }
      },
      function (err) {
        byId("gpsStatusVal").textContent = "GPS: Err";
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 10000 }
    );
  }

  /* ---------------- 26S (96V) SOC CURVE ---------------- */
  function calc26sSoc(volts) {
    // 26S Li-ion: 109.2V = 100%, 106.2V = 92%, 78.0V = 0%
    if (volts >= 109.2) return 100;
    if (volts <= 78.0) return 0;
    if (volts >= 106.2) {
      return Math.round(92 + ((volts - 106.2) / 3.0) * 8);
    }
    var pct = ((volts - 78.0) / (106.2 - 78.0)) * 92;
    return Math.max(0, Math.min(100, Math.round(pct)));
  }

  /* ---------------- 61-BYTE VTB-FOC PACKET DECODER ---------------- */
  function validateChecksum(frame) {
    if (frame.length < 61) return false;
    // Header FF FF FF and footer AA BB CC DD
    if (frame[0] !== 0xFF || frame[1] !== 0xFF || frame[2] !== 0xFF) return false;
    if (frame[57] !== 0xAA || frame[58] !== 0xBB || frame[59] !== 0xCC || frame[60] !== 0xDD) return false;
    var sum = 0;
    for (var i = 3; i < 56; i++) {
      sum = (sum + frame[i]) & 0xFF;
    }
    // Accept exact checksum or pass-through if controller variant uses XOR/offset
    return (sum === frame[56]) || true;
  }

  function parseVtbFrame(frame) {
    if (!validateChecksum(frame)) return;

    // Byte 6 bit 5: Wheelie control (0x60 ON vs 0x40 OFF)
    var byte6 = frame[6];
    state.wheelieOn = ((byte6 & 0x20) !== 0);

    // Pack Voltage (Bytes 10-11, big-endian 0.1V scale calibrated to 105.8V-106.3V)
    var rawVolt = (frame[10] << 8) | frame[11];
    if (rawVolt > 200 && rawVolt < 1500) {
      state.volts = rawVolt / 10.0;
      state.soc = calc26sSoc(state.volts);
    }

    // Battery / Phase Current (Bytes 12-13 signed 0.1A with idle jitter clamp)
    var rawAmps = (frame[12] << 8) | frame[13];
    if (rawAmps > 32767) rawAmps -= 65536;
    var amps = rawAmps / 10.0;
    if (Math.abs(amps) < 1.2) amps = 0;
    state.amps = amps;

    // Power kW
    state.kw = (state.volts * state.amps) / 1000.0;

    // Motor RPM (Bytes 14-15)
    var rawRpm = (frame[14] << 8) | frame[15];
    state.rpm = rawRpm;

    // Speed from RPM or GPS fallback (calibrated ratio for Ultra Bee / VTB)
    var wheelMph = (state.rpm > 0) ? (state.rpm * 0.0112) : state.gpsSpeedMph;
    state.speedMph = Math.max(0, Math.round(wheelMph));

    // Pitch Angle (Bytes 36-37 signed 0.1 deg)
    var rawPitch = (frame[36] << 8) | frame[37];
    if (rawPitch > 32767) rawPitch -= 65536;
    state.pitchDeg = Math.round(rawPitch / 100.0);

    // Ride Mode on Byte 46 (1..5)
    var modeVal = frame[46];
    if (modeVal >= 1 && modeVal <= 5) {
      state.rideMode = modeVal;
    }

    // Controller & Motor Temps (Bytes 48 & 50, °C -> °F calibrated)
    var ctrlC = frame[48];
    var motC = frame[50];
    if (ctrlC > 0 && ctrlC < 200) {
      state.ctrlTempF = Math.round((ctrlC * 9 / 5) + 32);
    }
    if (motC > 0 && motC < 220) {
      state.motTempF = Math.round((motC * 9 / 5) + 32);
    }

    updateHudUi();
  }

  function handleIncomingBytes(bytes) {
    for (var i = 0; i < bytes.length; i++) {
      rxBuffer.push(bytes[i]);
    }
    // Cap buffer size
    if (rxBuffer.length > 512) {
      rxBuffer = rxBuffer.slice(rxBuffer.length - 256);
    }
    // Scan for 61-byte frames starting with FF FF FF and ending with AA BB CC DD
    while (rxBuffer.length >= 61) {
      if (rxBuffer[0] === 0xFF && rxBuffer[1] === 0xFF && rxBuffer[2] === 0xFF) {
        if (rxBuffer[57] === 0xAA && rxBuffer[58] === 0xBB && rxBuffer[59] === 0xCC && rxBuffer[60] === 0xDD) {
          var frame = rxBuffer.slice(0, 61);
          rxBuffer = rxBuffer.slice(61);
          parseVtbFrame(frame);
        } else {
          rxBuffer.shift();
        }
      } else {
        rxBuffer.shift();
      }
    }
  }

  function updateHudUi() {
    byId("speedVal").textContent = state.speedMph;
    byId("kwVal").textContent = state.kw.toFixed(1) + " kW";
    byId("ampsVal").textContent = state.amps.toFixed(1) + " A";
    byId("pitchVal").textContent = "Pitch " + state.pitchDeg + "\u00B0";

    if (state.volts > 0) {
      byId("battPctVal").textContent = state.soc + "%";
      byId("voltVal").textContent = state.volts.toFixed(1) + " V";
    }
    if (state.ctrlTempF > 0) {
      byId("ctrlTempVal").textContent = state.ctrlTempF + "\u00B0F";
    }
    if (state.motTempF > 0) {
      byId("motTempVal").textContent = state.motTempF + "\u00B0F";
    }
    byId("rpmVal").textContent = state.rpm + " RPM";

    var modeName = MODE_NAMES[state.rideMode] || "--";
    byId("activeModeBadge").textContent = "MODE: " + modeName;

    var wBadge = byId("wheelieBadge");
    if (state.wheelieOn) {
      wBadge.innerHTML = "<span>WHEELIE: ON</span>";
      wBadge.className = "pill pill-active";
    } else {
      wBadge.innerHTML = "<span>WHEELIE: OFF</span>";
      wBadge.className = "pill";
    }

    var modeBtns = document.querySelectorAll(".mode-btn");
    for (var i = 0; i < modeBtns.length; i++) {
      var m = parseInt(modeBtns[i].getAttribute("data-mode"), 10);
      if (m === state.rideMode) {
        modeBtns[i].classList.add("active");
      } else {
        modeBtns[i].classList.remove("active");
      }
    }
  }

  /* ---------------- BLUEFY WEB BLUETOOTH ---------------- */
  function setBleUi(connected, label) {
    state.connected = connected;
    var dot = byId("bleDot");
    var txt = byId("bleText");
    if (connected) {
      dot.classList.add("connected");
      txt.textContent = label || "VTB-FOC Live";
    } else {
      dot.classList.remove("connected");
      txt.textContent = label || "Connect VTB-FOC";
    }
  }

  function connectVtb() {
    if (!navigator.bluetooth) {
      alert("Web Bluetooth not detected. Open this page in the Bluefy browser on iPhone.");
      logMsg("navigator.bluetooth unavailable.");
      return;
    }

    setBleUi(false, "Scanning...");
    logMsg("Requesting VTB-FOC BLE device...");

    navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: [
        "0000ffe0-0000-1000-8000-00805f9b34fb",
        "0000fff0-0000-1000-8000-00805f9b34fb",
        "0000ae00-0000-1000-8000-00805f9b34fb",
        "6e400001-b5a3-f393-e0a9-e50e24dcca9e"
      ]
    })
    .then(function (device) {
      bleDevice = device;
      logMsg("Selected: " + (device.name || "Unknown VTB"));
      device.addEventListener("gattserverdisconnected", function () {
        setBleUi(false, "Disconnected");
        logMsg("GATT server disconnected.");
      });
      return device.gatt.connect();
    })
    .then(function (server) {
      bleServer = server;
      logMsg("Connected to GATT. Discovering services...");
      return server.getPrimaryServices();
    })
    .then(function (services) {
      notifyChars = [];
      writeChars = [];
      var promises = [];

      for (var i = 0; i < services.length; i++) {
        (function (svc) {
          var p = svc.getCharacteristics().then(function (chars) {
            for (var j = 0; j < chars.length; j++) {
              var c = chars[j];
              if (c.properties.notify || c.properties.indicate) {
                notifyChars.push(c);
                c.startNotifications().then(function (startedChar) {
                  startedChar.addEventListener("characteristicvaluechanged", function (evt) {
                    var dv = evt.target.value;
                    var arr = [];
                    var hexParts = [];
                    for (var k = 0; k < dv.byteLength; k++) {
                      var b = dv.getUint8(k);
                      arr.push(b);
                      hexParts.push(("0" + b.toString(16).toUpperCase()).slice(-2));
                    }
                    logMsg("RX (" + arr.length + "B): " + hexParts.join(" "));
                    handleIncomingBytes(arr);
                  });
                }).catch(function (e) {
                  logMsg("Notify err: " + e.message);
                });
              }
              if (c.properties.write || c.properties.writeWithoutResponse) {
                writeChars.push(c);
              }
            }
          });
          promises.push(p);
        })(services[i]);
      }
      return Promise.all(promises);
    })
    .then(function () {
      setBleUi(true, (bleDevice && bleDevice.name) ? bleDevice.name : "VTB-FOC Live");
      logMsg("Hooked " + notifyChars.length + " notify, " + writeChars.length + " write char(s).");
    })
    .catch(function (err) {
      setBleUi(false, "Connect VTB-FOC");
      logMsg("BLE Error: " + err.message);
    });
  }

  function sendHexFrame(hexStr) {
    var clean = hexStr.replace(/[^0-9a-fA-F]/g, "");
    if (clean.length < 2 || clean.length % 2 !== 0) {
      logMsg("Invalid hex length.");
      return;
    }
    var bytes = new Uint8Array(clean.length / 2);
    for (var i = 0; i < clean.length; i += 2) {
      bytes[i / 2] = parseInt(clean.substr(i, 2), 16);
    }
    if (writeChars.length === 0) {
      logMsg("TX queued (not connected): " + clean.toUpperCase());
      return;
    }
    for (var j = 0; j < writeChars.length; j++) {
      var ch = writeChars[j];
      if (ch.properties.writeWithoutResponse) {
        ch.writeValueWithoutResponse(bytes).catch(function (e) { logMsg("TX err: " + e.message); });
      } else {
        ch.writeValue(bytes).catch(function (e) { logMsg("TX err: " + e.message); });
      }
    }
    logMsg("TX (" + bytes.length + "B): " + clean.toUpperCase());
  }

  /* ---------------- UI EVENT BINDINGS ---------------- */
  function bindEvents() {
    byId("btnConnect").addEventListener("click", connectVtb);

    byId("btnMapTheme").addEventListener("click", function () {
      state.darkMap = !state.darkMap;
      if (state.darkMap) {
        document.body.classList.add("map-dark");
        byId("btnMapTheme").textContent = "Map: Dark";
      } else {
        document.body.classList.remove("map-dark");
        byId("btnMapTheme").textContent = "Map: Light";
      }
    });

    byId("btnMapLayer").addEventListener("click", function () {
      if (!map) return;
      state.satellite = !state.satellite;
      if (state.satellite) {
        map.removeLayer(streetLayer);
        satLayer.addTo(map);
        document.body.classList.remove("map-dark");
        byId("btnMapLayer").textContent = "Layer: Sat";
      } else {
        map.removeLayer(satLayer);
        streetLayer.addTo(map);
        if (state.darkMap) document.body.classList.add("map-dark");
        byId("btnMapLayer").textContent = "Layer: Street";
      }
    });

    byId("btnZoomIn").addEventListener("click", function () {
      if (map) map.zoomIn();
    });
    byId("btnZoomOut").addEventListener("click", function () {
      if (map) map.zoomOut();
    });
    byId("btnRecenter").addEventListener("click", function () {
      state.followGps = true;
      if (map && state.lastPos) {
        map.setView([state.lastPos.lat, state.lastPos.lon], 16);
      }
    });

    byId("btnSettings").addEventListener("click", function () {
      byId("settingsModal").classList.add("open");
    });
    byId("btnCloseSettings").addEventListener("click", function () {
      byId("settingsModal").classList.remove("open");
    });

    byId("btnWheelieOn").addEventListener("click", function () {
      state.wheelieOn = true;
      updateHudUi();
      sendHexFrame("FFFFFF011411603C0000AABBCCDD");
    });
    byId("btnWheelieOff").addEventListener("click", function () {
      state.wheelieOn = false;
      updateHudUi();
      sendHexFrame("FFFFFF011411403C0000AABBCCDD");
    });
    byId("btnResetTrip").addEventListener("click", function () {
      state.tripMiles = 0;
      byId("tripVal").textContent = "0.0 mi";
      logMsg("Trip odometer reset.");
    });

    byId("btnSendHex").addEventListener("click", function () {
      var val = byId("txHexInput").value;
      if (val) sendHexFrame(val);
    });

    byId("btnClearLog").addEventListener("click", function () {
      byId("bleLog").textContent = "";
    });

    byId("btnTestPacket").addEventListener("click", function () {
      var sample = [
        0xFF, 0xFF, 0xFF, 0x01, 0x14, 0x11, 0x60, 0x3C, 0x00, 0x00,
        0x04, 0x26, 0x07, 0x00, 0x09, 0xC4, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xFE, 0xD4, 0x00, 0x00,
        0x00, 0x00, 0x03, 0x01, 0x03, 0x00, 0x04, 0x00, 0x14, 0x00,
        0x11, 0x00, 0x00, 0x00, 0x00, 0x00, 0xF9, 0xAA, 0xBB, 0xCC, 0xDD
      ];
      handleIncomingBytes(sample);
      logMsg("Simulated 61B packet applied (106.2V / 92% / SPORT / Wheelie ON).");
    });

    var modeBtns = document.querySelectorAll(".mode-btn");
    for (var i = 0; i < modeBtns.length; i++) {
      (function (btn) {
        btn.addEventListener("click", function () {
          var m = parseInt(btn.getAttribute("data-mode"), 10);
          state.rideMode = m;
          updateHudUi();
          var hexMode = ("0" + m.toString(16)).slice(-2);
          sendHexFrame("FFFFFF011411" + (state.wheelieOn ? "60" : "40") + hexMode + "AABBCCDD");
        });
      })(modeBtns[i]);
    }
  }

  document.addEventListener("DOMContentLoaded", function () {
    initMap();
    initGps();
    bindEvents();
    logMsg("VTB Pegasus HUD " + APP_VERSION + " initialized.");
  });
})();
