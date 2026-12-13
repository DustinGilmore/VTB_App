/* VTB Pegasus HUD v38 - Full Two-Way 61B Checksummed TX + Short TX Fallback */
(function () {
  "use strict";

  var APP_VERSION = "v38";
  var bleDevice = null;
  var bleServer = null;
  var notifyChars = [];
  var writeChars = [];
  var rxBuffer = [];
  var lastFrameBytes = null;
  var lastFrameHex = "";

  // Baseline 61-byte template from VTB-FOC-Dustin capture
  var DEFAULT_TEMPLATE = [
    0xFF, 0xFF, 0xFF, 0x01, 0x14, 0x11, 0x60, 0x5A, 0x00, 0x00,
    0x04, 0x23, 0x09, 0x05, 0x03, 0xC0, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xD8, 0x0C, 0xFD, 0x91,
    0x00, 0x00, 0x00, 0x00, 0x03, 0x01, 0x05, 0x00, 0x56, 0x00,
    0x54, 0x00, 0x00, 0x00, 0x00, 0x00, 0xFA, 0xAA, 0xBB, 0xCC, 0xDD
  ];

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
    rawPitchDeg: 0,
    pitchOffsetDeg: 0,
    pitchDeg: 0,
    rideMode: 3,
    wheelieOn: false,
    tripMiles: 0,
    lastPos: null,
    followGps: true,
    darkMap: true,
    satellite: false,
    useFull61Tx: true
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

  function bytesToHex(arr) {
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      out.push(("0" + (arr[i] & 0xFF).toString(16).toUpperCase()).slice(-2));
    }
    return out.join(" ");
  }

  function logMsg(msg) {
    var logEl = byId("bleLog");
    if (!logEl) return;
    var now = new Date();
    var ts = now.toTimeString().split(" ")[0];
    logEl.textContent = "[" + ts + "] " + msg + "\n" + logEl.textContent.slice(0, 4500);
  }

  /* ---------------- MAP INITIALIZATION ---------------- */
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
      function () {
        byId("gpsStatusVal").textContent = "GPS: Err";
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 10000 }
    );
  }

  /* ---------------- 26S (96V) SOC CURVE ---------------- */
  function calc26sSoc(volts) {
    if (volts >= 109.2) return 100;
    if (volts <= 78.0) return 0;
    if (volts >= 106.2) {
      return Math.round(92 + ((volts - 106.2) / 3.0) * 8);
    }
    var pct = ((volts - 78.0) / (106.2 - 78.0)) * 92;
    return Math.max(0, Math.min(100, Math.round(pct)));
  }

  /* ---------------- 61-BYTE VTB-FOC PACKET DECODER ---------------- */
  function calcChecksum56(frame) {
    var sum = 0;
    for (var i = 0; i < 56; i++) {
      sum = (sum + frame[i]) & 0xFF;
    }
    return sum;
  }

  function validateFrame(frame) {
    if (frame.length < 61) return false;
    if (frame[0] !== 0xFF || frame[1] !== 0xFF || frame[2] !== 0xFF) return false;
    if (frame[57] !== 0xAA || frame[58] !== 0xBB || frame[59] !== 0xCC || frame[60] !== 0xDD) return false;
    return calcChecksum56(frame) === frame[56];
  }

  function parseVtbFrame(frame) {
    if (!validateFrame(frame)) return;

    lastFrameBytes = frame.slice(0);
    lastFrameHex = bytesToHex(frame);

    // Byte 6 bit 5: Wheelie control (0x60 = ON, 0x40 = OFF)
    state.wheelieOn = ((frame[6] & 0x20) !== 0);

    // Bytes 10-11: Pack Voltage in 0.1V
    var rawVolt = (frame[10] << 8) | frame[11];
    if (rawVolt > 200 && rawVolt < 1500) {
      state.volts = rawVolt / 10.0;
      state.soc = calc26sSoc(state.volts);
    }

    // Bytes 16-17: Live Phase/Battery Current in 0.1A
    var rawAmps = (frame[16] << 8) | frame[17];
    if (rawAmps > 32767) rawAmps -= 65536;
    var amps = rawAmps / 10.0;
    if (Math.abs(amps) < 1.0) amps = 0;
    state.amps = amps;

    // Power kW
    state.kw = (state.volts * state.amps) / 1000.0;

    // Bytes 18-19: Live Motor RPM
    var rawRpm = (frame[18] << 8) | frame[19];
    if (rawRpm > 32767) rawRpm = Math.abs(rawRpm - 65536);
    if (rawRpm < 15) rawRpm = 0;
    state.rpm = rawRpm;

    // Speed from RPM or GPS fallback
    var wheelMph = (state.rpm > 0) ? (state.rpm * 0.0112) : state.gpsSpeedMph;
    state.speedMph = Math.max(0, Math.round(wheelMph));

    // Bytes 38-39: Pitch Angle (signed / 200)
    var rawPitch = (frame[38] << 8) | frame[39];
    if (rawPitch > 32767) rawPitch -= 65536;
    state.rawPitchDeg = Math.round(rawPitch / 200.0);
    state.pitchDeg = state.rawPitchDeg - state.pitchOffsetDeg;

    // Byte 46: Active Ride Mode (1..5)
    var modeVal = frame[46];
    if (modeVal >= 1 && modeVal <= 5) {
      state.rideMode = modeVal;
    }

    // Bytes 48 & 50: Controller & Motor Temps with -66°C sensor offset
    var ctrlC = frame[48] - 66;
    var motC = frame[50] - 66;
    if (ctrlC > -40 && ctrlC < 160) {
      state.ctrlTempF = Math.round((ctrlC * 9 / 5) + 32);
    }
    if (motC > -40 && motC < 180) {
      state.motTempF = Math.round((motC * 9 / 5) + 32);
    }

    updateHudUi();
  }

  function handleIncomingBytes(bytes) {
    for (var i = 0; i < bytes.length; i++) {
      rxBuffer.push(bytes[i]);
    }
    if (rxBuffer.length > 512) {
      rxBuffer = rxBuffer.slice(rxBuffer.length - 256);
    }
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
    if (state.ctrlTempF !== 0) {
      byId("ctrlTempVal").textContent = state.ctrlTempF + "\u00B0F";
    }
    if (state.motTempF !== 0) {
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

  /* ---------------- TWO-WAY BLE TX BUILDER & SENDER ---------------- */
  function writeRawBytes(byteArray) {
    var payload = new Uint8Array(byteArray);
    var hexReadable = bytesToHex(byteArray);

    if (writeChars.length === 0) {
      logMsg("TX preview (not connected, " + payload.length + "B): " + hexReadable);
      return;
    }

    // Write in 20-byte BLE MTU chunks if payload > 20 bytes
    var chunkSize = 20;
    for (var j = 0; j < writeChars.length; j++) {
      (function (ch) {
        var offset = 0;
        function sendNextChunk() {
          if (offset >= payload.length) return;
          var slice = payload.slice(offset, offset + chunkSize);
          offset += chunkSize;
          if (ch.properties.writeWithoutResponse) {
            ch.writeValueWithoutResponse(slice)
              .then(sendNextChunk)
              .catch(function (e) { logMsg("TX chunk err: " + e.message); });
          } else {
            ch.writeValue(slice)
              .then(sendNextChunk)
              .catch(function (e) { logMsg("TX chunk err: " + e.message); });
          }
        }
        sendNextChunk();
      })(writeChars[j]);
    }
    logMsg("TX (" + payload.length + "B): " + hexReadable);
  }

  function sendControlState(targetMode, targetWheelie) {
    var mode = (targetMode >= 1 && targetMode <= 5) ? targetMode : (state.rideMode || 3);
    var wheelie = !!targetWheelie;

    if (state.useFull61Tx) {
      // Clone last live 61B frame (or default template), patch Byte 6, Byte 7, Byte 46, and Byte 56 checksum
      var frame = (lastFrameBytes && lastFrameBytes.length === 61)
        ? lastFrameBytes.slice(0)
        : DEFAULT_TEMPLATE.slice(0);

      // Byte 3 command/direction flag: 0x02 (host write) or keep controller format with patched flags
      frame[6] = wheelie ? (frame[6] | 0x20) : (frame[6] & ~0x20);
      frame[7] = wheelie ? 0x5A : 0x3C;
      frame[46] = mode & 0xFF;
      frame[56] = calcChecksum56(frame);
      writeRawBytes(frame);
    } else {
      // Compact command frame format
      var b6 = wheelie ? 0x60 : 0x40;
      var b7 = wheelie ? 0x5A : 0x3C;
      var shortFrame = [0xFF, 0xFF, 0xFF, 0x01, 0x14, 0x11, b6, b7, mode & 0xFF, 0xAA, 0xBB, 0xCC, 0xDD];
      writeRawBytes(shortFrame);
    }
  }

  function sendHexFrame(hexStr) {
    var clean = hexStr.replace(/[^0-9a-fA-F]/g, "");
    if (clean.length < 2 || clean.length % 2 !== 0) {
      logMsg("Invalid hex length.");
      return;
    }
    var bytes = [];
    for (var i = 0; i < clean.length; i += 2) {
      bytes.push(parseInt(clean.substr(i, 2), 16));
    }
    writeRawBytes(bytes);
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
                    for (var k = 0; k < dv.byteLength; k++) {
                      arr.push(dv.getUint8(k));
                    }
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

  /* ---------------- UI EVENT BINDINGS ---------------- */
  function bindEvents() {
    byId("btnConnect").addEventListener("click", connectVtb);

    // Top HUD Wheelie pill acts as a live two-way toggle button
    byId("wheelieBadge").addEventListener("click", function () {
      state.wheelieOn = !state.wheelieOn;
      updateHudUi();
      sendControlState(state.rideMode, state.wheelieOn);
    });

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

    byId("btnTxProtocolToggle").addEventListener("click", function () {
      state.useFull61Tx = !state.useFull61Tx;
      byId("btnTxProtocolToggle").textContent = state.useFull61Tx
        ? "TX Format: Full 61B + Checksum"
        : "TX Format: Short Frame";
      logMsg("Switched TX format to " + (state.useFull61Tx ? "Full 61B + Checksum" : "Short Frame"));
    });

    byId("btnZeroPitch").addEventListener("click", function () {
      state.pitchOffsetDeg = state.rawPitchDeg;
      state.pitchDeg = 0;
      updateHudUi();
      logMsg("Pitch zeroed at raw offset " + state.pitchOffsetDeg + " deg.");
    });

    byId("btnWheelieOn").addEventListener("click", function () {
      state.wheelieOn = true;
      updateHudUi();
      sendControlState(state.rideMode, true);
    });
    byId("btnWheelieOff").addEventListener("click", function () {
      state.wheelieOn = false;
      updateHudUi();
      sendControlState(state.rideMode, false);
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

    byId("btnCopyLastFrame").addEventListener("click", function () {
      if (!lastFrameHex) {
        logMsg("No 61B frame captured yet.");
        return;
      }
      logMsg("LAST 61B FRAME: " + lastFrameHex);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(lastFrameHex).catch(function () {});
      }
    });

    byId("btnLoadLastToTx").addEventListener("click", function () {
      var hexToLoad = lastFrameHex || bytesToHex(DEFAULT_TEMPLATE);
      byId("txHexInput").value = hexToLoad;
      logMsg("Loaded 61B frame into TX box.");
    });

    var modeBtns = document.querySelectorAll(".mode-btn");
    for (var i = 0; i < modeBtns.length; i++) {
      (function (btn) {
        btn.addEventListener("click", function () {
          var m = parseInt(btn.getAttribute("data-mode"), 10);
          state.rideMode = m;
          updateHudUi();
          sendControlState(m, state.wheelieOn);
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
