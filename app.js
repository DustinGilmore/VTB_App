/* VTB Pegasus HUD v44 - Restored GPS Route Breadcrumb Tracker + GPX Export + Clean HUD */
(function () {
  "use strict";

  var APP_VERSION = "v44";
  var bleDevice = null;
  var bleServer = null;
  var notifyChars = [];
  var writeChars = [];
  var rxBuffer = [];
  var lastFrameBytes = null;
  var lastFrameHex = "";
  var reconnectTimer = null;
  var manualDisconnect = false;
  var camStream = null;

  var DEFAULT_TEMPLATE = [
    0xFF, 0xFF, 0xFF, 0x01, 0x14, 0x11, 0x40, 0x3C, 0x00, 0x00,
    0x04, 0x22, 0x07, 0x00, 0x03, 0x0C, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xD8, 0x0C, 0xFD, 0x91,
    0x00, 0x00, 0x00, 0x00, 0x03, 0x01, 0x03, 0x00, 0x56, 0x00,
    0x55, 0x00, 0x00, 0x00, 0x00, 0x00, 0xFF, 0xAA, 0xBB, 0xCC, 0xDD
  ];

  var state = {
    connected: false,
    viewMode: "map",
    camMirrored: false,
    routeTracking: true,
    routePoints: [],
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
    txArmed: false,
    onlyPrimaryUart: true,
    useFull61Tx: false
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

  function setText(id, text) {
    var el = byId(id);
    if (el) el.textContent = text;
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
    logEl.textContent = "[" + ts + "] " + msg + "\n" + logEl.textContent.slice(0, 5000);
  }

  /* ---------------- MAP & ROUTE BREADCRUMB TRACKER ---------------- */
  var map = null;
  var streetLayer = null;
  var satLayer = null;
  var riderMarker = null;
  var routePolyline = null;
  var routeStartMarker = null;

  function refreshViewportSize() {
    var vp = byId("viewport");
    if (vp && window.visualViewport) {
      vp.style.width = Math.max(window.innerWidth, window.visualViewport.width) + "px";
      vp.style.height = Math.max(window.innerHeight, window.visualViewport.height) + "px";
    }
    if (map && state.viewMode === "map") {
      map.invalidateSize({ animate: false });
    }
  }

  function saveRouteStorage() {
    try {
      localStorage.setItem("vtb_route_v44", JSON.stringify({
        tripMiles: state.tripMiles,
        points: state.routePoints.slice(-2000)
      }));
    } catch (e) {}
  }

  function updateRouteStatsUi() {
    var status = state.routeTracking ? "Recording" : "Paused";
    setText("routeStatsText", "Route Breadcrumb: " + status + " (" + state.routePoints.length + " pts, " + state.tripMiles.toFixed(2) + " mi)");
  }

  function restoreRouteStorage() {
    try {
      var raw = localStorage.getItem("vtb_route_v44");
      if (!raw) return;
      var data = JSON.parse(raw);
      if (data && Array.isArray(data.points) && data.points.length > 0) {
        state.routePoints = data.points;
        state.tripMiles = typeof data.tripMiles === "number" ? data.tripMiles : 0;
        setText("tripVal", state.tripMiles.toFixed(1) + " mi");
        var latLngs = [];
        for (var i = 0; i < state.routePoints.length; i++) {
          latLngs.push([state.routePoints[i].lat, state.routePoints[i].lon]);
        }
        if (routePolyline) {
          routePolyline.setLatLngs(latLngs);
        }
        if (latLngs.length > 0 && map) {
          routeStartMarker = L.circleMarker(latLngs[0], {
            radius: 5,
            fillColor: "#22c55e",
            color: "#ffffff",
            weight: 1.5,
            fillOpacity: 0.95
          }).addTo(map);
        }
        updateRouteStatsUi();
      }
    } catch (e) {}
  }

  function initMap() {
    if (typeof L === "undefined") {
      logMsg("Leaflet failed to load.");
      return;
    }
    map = L.map("map", {
      zoomControl: false,
      attributionControl: false,
      touchZoom: true,
      scrollWheelZoom: true,
      doubleClickZoom: true,
      dragging: true
    }).setView([38.2431, -93.3821], 15);

    streetLayer = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19
    });

    satLayer = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
      maxZoom: 19
    });

    streetLayer.addTo(map);

    routePolyline = L.polyline([], {
      color: "#38bdf8",
      weight: 4,
      opacity: 0.9,
      lineJoin: "round"
    }).addTo(map);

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

    restoreRouteStorage();
    refreshViewportSize();
    setTimeout(refreshViewportSize, 150);
    setTimeout(refreshViewportSize, 600);
  }

  function clearRouteAndTrip() {
    state.routePoints = [];
    state.tripMiles = 0;
    setText("tripVal", "0.0 mi");
    if (routePolyline) {
      routePolyline.setLatLngs([]);
    }
    if (routeStartMarker && map) {
      map.removeLayer(routeStartMarker);
      routeStartMarker = null;
    }
    saveRouteStorage();
    updateRouteStatsUi();
    logMsg("Route track & trip odometer cleared.");
  }

  function exportGpx() {
    if (state.routePoints.length === 0) {
      logMsg("No route points recorded yet to export.");
      return;
    }
    var lines = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<gpx version="1.1" creator="VTB Pegasus HUD">',
      '  <trk><name>VTB Ride ' + new Date().toISOString().slice(0, 10) + '</name><trkseg>'
    ];
    for (var i = 0; i < state.routePoints.length; i++) {
      var pt = state.routePoints[i];
      lines.push('    <trkpt lat="' + pt.lat.toFixed(6) + '" lon="' + pt.lon.toFixed(6) + '"><time>' + new Date(pt.t).toISOString() + '</time></trkpt>');
    }
    lines.push('  </trkseg></trk></gpx>');
    var blob = new Blob([lines.join("\n")], { type: "application/gpx+xml" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = "vtb-route-" + Date.now() + ".gpx";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    logMsg("Exported GPX (" + state.routePoints.length + " points).");
  }

  /* ---------------- REAR CAMERA HANDLER ---------------- */
  function startRearCamera() {
    var video = byId("rearCam");
    var overlay = byId("camStatusOverlay");
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      if (overlay) {
        overlay.style.display = "block";
        overlay.textContent = "Camera API unavailable (requires HTTPS in Bluefy).";
      }
      logMsg("getUserMedia unavailable.");
      return;
    }

    if (overlay) {
      overlay.style.display = "block";
      overlay.textContent = "Starting rear camera...";
    }

    var constraints = {
      audio: false,
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1920 },
        height: { ideal: 1080 }
      }
    };

    navigator.mediaDevices.getUserMedia(constraints)
      .then(function (stream) {
        camStream = stream;
        if (video) {
          video.srcObject = stream;
          video.play().catch(function () {});
        }
        if (overlay) overlay.style.display = "none";
        logMsg("Rear camera active.");
      })
      .catch(function (err) {
        if (overlay) {
          overlay.style.display = "block";
          overlay.textContent = "Camera error: " + err.message;
        }
        logMsg("Camera error: " + err.message);
      });
  }

  function stopRearCamera() {
    var video = byId("rearCam");
    var overlay = byId("camStatusOverlay");
    if (camStream) {
      var tracks = camStream.getTracks();
      for (var i = 0; i < tracks.length; i++) {
        tracks[i].stop();
      }
      camStream = null;
    }
    if (video) {
      video.srcObject = null;
    }
    if (overlay) {
      overlay.style.display = "none";
    }
  }

  function setViewMode(mode) {
    state.viewMode = mode;
    var mapEl = byId("map");
    var camEl = byId("rearCam");
    var btn = byId("btnViewToggle");

    if (mode === "cam") {
      if (mapEl) mapEl.style.display = "none";
      if (camEl) camEl.style.display = "block";
      if (btn) btn.textContent = "View: Cam";
      startRearCamera();
    } else {
      stopRearCamera();
      if (camEl) camEl.style.display = "none";
      if (mapEl) mapEl.style.display = "block";
      if (btn) btn.textContent = "View: Map";
      setTimeout(refreshViewportSize, 60);
    }
  }

  /* ---------------- GPS TRACKING + BREADCRUMB RECORDING ---------------- */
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
      setText("gpsStatusVal", "N/A");
      return;
    }
    navigator.geolocation.watchPosition(
      function (pos) {
        var lat = pos.coords.latitude;
        var lon = pos.coords.longitude;
        var spdMps = pos.coords.speed;
        state.gpsSpeedMph = (spdMps !== null && !isNaN(spdMps) && spdMps >= 0) ? (spdMps * 2.23694) : 0;

        var movedEnough = false;
        if (!state.lastPos) {
          movedEnough = true;
        } else {
          var dist = haversineMiles(state.lastPos.lat, state.lastPos.lon, lat, lon);
          if (dist > 0.002 && dist < 1.0) {
            movedEnough = true;
            if (state.routeTracking) {
              state.tripMiles += dist;
              setText("tripVal", state.tripMiles.toFixed(1) + " mi");
            }
          }
        }

        if (movedEnough && state.routeTracking) {
          state.routePoints.push({ lat: lat, lon: lon, t: Date.now() });
          if (routePolyline) {
            routePolyline.addLatLng([lat, lon]);
          }
          if (state.routePoints.length === 1 && map && !routeStartMarker) {
            routeStartMarker = L.circleMarker([lat, lon], {
              radius: 5,
              fillColor: "#22c55e",
              color: "#ffffff",
              weight: 1.5,
              fillOpacity: 0.95
            }).addTo(map);
          }
          saveRouteStorage();
          updateRouteStatsUi();
        }

        state.lastPos = { lat: lat, lon: lon };
        setText("gpsStatusVal", "Lock");

        if (riderMarker) {
          riderMarker.setLatLng([lat, lon]);
        }
        if (map && state.followGps && state.viewMode === "map") {
          map.setView([lat, lon], map.getZoom());
        }
        if (!state.connected) {
          setText("speedVal", Math.round(state.gpsSpeedMph));
        }
      },
      function () {
        setText("gpsStatusVal", "Err");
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

    state.wheelieOn = ((frame[6] & 0x20) !== 0);

    var rawVolt = (frame[10] << 8) | frame[11];
    if (rawVolt > 200 && rawVolt < 1500) {
      state.volts = rawVolt / 10.0;
      state.soc = calc26sSoc(state.volts);
    }

    var rawAmps = (frame[16] << 8) | frame[17];
    if (rawAmps > 32767) rawAmps -= 65536;
    var amps = rawAmps / 10.0;
    if (Math.abs(amps) < 1.0) amps = 0;
    state.amps = amps;

    state.kw = (state.volts * state.amps) / 1000.0;

    var rawRpm = (frame[18] << 8) | frame[19];
    if (rawRpm > 32767) rawRpm = Math.abs(rawRpm - 65536);
    if (rawRpm < 15) rawRpm = 0;
    state.rpm = rawRpm;

    var wheelMph = (state.rpm > 0) ? (state.rpm * 0.0112) : state.gpsSpeedMph;
    state.speedMph = Math.max(0, Math.round(wheelMph));

    var rawPitch = (frame[38] << 8) | frame[39];
    if (rawPitch > 32767) rawPitch -= 65536;
    state.rawPitchDeg = Math.round(rawPitch / 200.0);
    state.pitchDeg = state.rawPitchDeg - state.pitchOffsetDeg;

    var modeVal = frame[46];
    if (modeVal >= 1 && modeVal <= 5) {
      state.rideMode = modeVal;
    }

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
    setText("speedVal", state.speedMph);
    setText("kwVal", state.kw.toFixed(1) + " kW");
    setText("ampsVal", state.amps.toFixed(1) + "A");
    setText("pitchVal", state.pitchDeg + "\u00B0");

    if (state.volts > 0) {
      setText("battPctVal", state.soc + "%");
      setText("voltVal", state.volts.toFixed(1) + "V");
    }
    if (state.ctrlTempF !== 0) {
      setText("ctrlTempVal", state.ctrlTempF + "\u00B0F");
    }
    if (state.motTempF !== 0) {
      setText("motTempVal", state.motTempF + "\u00B0F");
    }
    setText("rpmVal", state.rpm);

    var modeName = MODE_NAMES[state.rideMode] || "--";
    setText("activeModeBadge", "MODE: " + modeName);

    var wBadge = byId("wheelieBadge");
    if (wBadge) {
      if (state.wheelieOn) {
        wBadge.innerHTML = "<span>WHEELIE: ON</span>";
        wBadge.className = "pill pill-active";
      } else {
        wBadge.innerHTML = "<span>WHEELIE: OFF</span>";
        wBadge.className = "pill";
      }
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

  /* ---------------- SAFE BLE WRITE HANDLER ---------------- */
  function isPrimaryUartChar(uuid) {
    var u = (uuid || "").toLowerCase();
    return (
      u.indexOf("ffe1") !== -1 ||
      u.indexOf("fff1") !== -1 ||
      u.indexOf("fff2") !== -1 ||
      u.indexOf("6e400002") !== -1
    );
  }

  function writeRawBytes(byteArray, forceBypass) {
    if (!state.txArmed && !forceBypass) {
      logMsg("TX blocked (Safe Sync ON). Enable 'TX Write: ARMED' in Settings to send writes.");
      return;
    }

    var targets = [];
    for (var i = 0; i < writeChars.length; i++) {
      if (!state.onlyPrimaryUart || isPrimaryUartChar(writeChars[i].uuid)) {
        targets.push(writeChars[i]);
      }
    }

    if (targets.length === 0) {
      logMsg("No matching UART write characteristic found.");
      return;
    }

    var payload = new Uint8Array(byteArray);
    var hexReadable = bytesToHex(byteArray);
    var ch = targets[0];
    var chunkSize = 20;
    var offset = 0;

    function sendNextChunk() {
      if (offset >= payload.length) return;
      var slice = payload.slice(offset, offset + chunkSize);
      offset += chunkSize;
      var writePromise = ch.properties.writeWithoutResponse
        ? ch.writeValueWithoutResponse(slice)
        : ch.writeValue(slice);

      writePromise
        .then(function () {
          if (offset < payload.length) {
            setTimeout(sendNextChunk, 35);
          }
        })
        .catch(function (e) {
          logMsg("TX err on " + ch.uuid.slice(4, 8) + ": " + e.message);
        });
    }

    sendNextChunk();
    logMsg("TX -> " + ch.uuid.slice(4, 8).toUpperCase() + " (" + payload.length + "B): " + hexReadable);
  }

  function sendControlState(targetMode, targetWheelie) {
    if (!state.txArmed) {
      logMsg("HUD updated locally (TX Write OFF so BLE stays connected).");
      return;
    }
    var mode = (targetMode >= 1 && targetMode <= 5) ? targetMode : (state.rideMode || 3);
    var wheelie = !!targetWheelie;

    if (state.useFull61Tx) {
      var frame = (lastFrameBytes && lastFrameBytes.length === 61)
        ? lastFrameBytes.slice(0)
        : DEFAULT_TEMPLATE.slice(0);
      frame[6] = wheelie ? (frame[6] | 0x20) : (frame[6] & ~0x20);
      frame[7] = wheelie ? 0x5A : 0x3C;
      frame[46] = mode & 0xFF;
      frame[56] = calcChecksum56(frame);
      writeRawBytes(frame, false);
    } else {
      var b6 = wheelie ? 0x60 : 0x40;
      var b7 = wheelie ? 0x5A : 0x3C;
      var shortFrame = [0xFF, 0xFF, 0xFF, 0x01, 0x14, 0x11, b6, b7, mode & 0xFF, 0xAA, 0xBB, 0xCC, 0xDD];
      writeRawBytes(shortFrame, false);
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
    writeRawBytes(bytes, true);
  }

  /* ---------------- BLUEFY WEB BLUETOOTH + AUTO-RECONNECT ---------------- */
  function setBleUi(status, label) {
    var dot = byId("bleDot");
    var txt = byId("bleText");
    if (dot) dot.className = "dot";
    if (status === "connected") {
      state.connected = true;
      if (dot) dot.classList.add("connected");
      if (txt) txt.textContent = label || "VTB-FOC Live";
    } else if (status === "reconnecting") {
      state.connected = false;
      if (dot) dot.classList.add("reconnecting");
      if (txt) txt.textContent = label || "Reconnecting...";
    } else {
      state.connected = false;
      if (txt) txt.textContent = label || "Connect VTB-FOC";
    }
  }

  function hookGattServer(server) {
    bleServer = server;
    return server.getPrimaryServices().then(function (services) {
      notifyChars = [];
      writeChars = [];
      var promises = [];

      for (var i = 0; i < services.length; i++) {
        (function (svc) {
          var p = svc.getCharacteristics().then(function (chars) {
            for (var j = 0; j < chars.length; j++) {
              var c = chars[j];
              var flags = [];
              if (c.properties.read) flags.push("R");
              if (c.properties.write) flags.push("W");
              if (c.properties.writeWithoutResponse) flags.push("WNR");
              if (c.properties.notify) flags.push("N");
              if (c.properties.indicate) flags.push("I");
              logMsg("Char " + c.uuid.slice(4, 8).toUpperCase() + " [" + flags.join(",") + "]");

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
    }).then(function () {
      var devName = (bleDevice && bleDevice.name) ? bleDevice.name : "VTB-FOC Live";
      setBleUi("connected", devName);
      logMsg("Live! Hooked " + notifyChars.length + " notify, " + writeChars.length + " write char(s).");
    });
  }

  function attemptReconnect() {
    if (!bleDevice || manualDisconnect) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    setBleUi("reconnecting", "Reconnecting...");
    logMsg("Auto-reconnecting to " + (bleDevice.name || "VTB-FOC") + "...");

    bleDevice.gatt.connect()
      .then(hookGattServer)
      .catch(function (err) {
        logMsg("Reconnect retry in 2s: " + err.message);
        reconnectTimer = setTimeout(attemptReconnect, 2000);
      });
  }

  function connectVtb() {
    if (!navigator.bluetooth) {
      alert("Web Bluetooth not detected. Open this page in the Bluefy browser on iPhone.");
      logMsg("navigator.bluetooth unavailable.");
      return;
    }

    manualDisconnect = false;
    setBleUi("disconnected", "Scanning...");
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
        setBleUi("disconnected", "Disconnected");
        logMsg("GATT disconnected.");
        if (!manualDisconnect) {
          reconnectTimer = setTimeout(attemptReconnect, 1000);
        }
      });
      return device.gatt.connect();
    })
    .then(hookGattServer)
    .catch(function (err) {
      setBleUi("disconnected", "Connect VTB-FOC");
      logMsg("BLE Error: " + err.message);
    });
  }

  /* ---------------- SAFE EVENT HELPER & UI BINDINGS ---------------- */
  function onClick(id, handler) {
    var el = byId(id);
    if (el) el.addEventListener("click", handler);
  }

  function bindEvents() {
    onClick("btnConnect", connectVtb);

    onClick("btnViewToggle", function () {
      setViewMode(state.viewMode === "map" ? "cam" : "map");
    });

    onClick("btnRouteToggle", function () {
      state.routeTracking = !state.routeTracking;
      setText("btnRouteToggle", state.routeTracking ? "Route Track: ON" : "Route Track: PAUSED");
      updateRouteStatsUi();
    });

    onClick("btnClearRoute", clearRouteAndTrip);
    onClick("btnExportGpx", exportGpx);

    onClick("btnCamMirror", function () {
      state.camMirrored = !state.camMirrored;
      var camEl = byId("rearCam");
      if (camEl) {
        if (state.camMirrored) camEl.classList.add("mirror");
        else camEl.classList.remove("mirror");
      }
      setText("btnCamMirror", state.camMirrored ? "Cam Mirror: ON" : "Cam Mirror: OFF");
    });

    onClick("wheelieBadge", function () {
      state.wheelieOn = !state.wheelieOn;
      updateHudUi();
      sendControlState(state.rideMode, state.wheelieOn);
    });

    onClick("btnMapTheme", function () {
      state.darkMap = !state.darkMap;
      if (state.darkMap) {
        document.body.classList.add("map-dark");
        setText("btnMapTheme", "Map: Dark");
      } else {
        document.body.classList.remove("map-dark");
        setText("btnMapTheme", "Map: Light");
      }
    });

    onClick("btnMapLayer", function () {
      if (!map) return;
      state.satellite = !state.satellite;
      if (state.satellite) {
        map.removeLayer(streetLayer);
        satLayer.addTo(map);
        document.body.classList.remove("map-dark");
        setText("btnMapLayer", "Layer: Sat");
      } else {
        map.removeLayer(satLayer);
        streetLayer.addTo(map);
        if (state.darkMap) document.body.classList.add("map-dark");
        setText("btnMapLayer", "Layer: Street");
      }
    });

    onClick("btnRecenter", function () {
      state.followGps = true;
      if (state.viewMode !== "map") {
        setViewMode("map");
      }
      if (map && state.lastPos) {
        map.setView([state.lastPos.lat, state.lastPos.lon], 16);
      }
    });

    onClick("btnSettings", function () {
      var modal = byId("settingsModal");
      if (modal) modal.classList.add("open");
    });

    onClick("btnCloseSettings", function () {
      var modal = byId("settingsModal");
      if (modal) modal.classList.remove("open");
    });

    onClick("btnTxArmToggle", function () {
      state.txArmed = !state.txArmed;
      var btn = byId("btnTxArmToggle");
      if (!btn) return;
      if (state.txArmed) {
        btn.textContent = "TX Write: ARMED (Live)";
        btn.className = "action-btn danger";
        logMsg("TX Write ARMED. Tapping mode buttons will write to UART characteristic.");
      } else {
        btn.textContent = "TX Write: OFF (Safe Sync)";
        btn.className = "action-btn";
        logMsg("TX Write set to OFF (Safe Sync).");
      }
    });

    onClick("btnTargetCharToggle", function () {
      state.onlyPrimaryUart = !state.onlyPrimaryUart;
      setText("btnTargetCharToggle", state.onlyPrimaryUart
        ? "Target: FFE1/FFF1 Only"
        : "Target: All Write Chars");
    });

    onClick("btnTxProtocolToggle", function () {
      state.useFull61Tx = !state.useFull61Tx;
      setText("btnTxProtocolToggle", state.useFull61Tx
        ? "Format: Full 61B + Checksum"
        : "Format: Short Frame");
    });

    onClick("btnZeroPitch", function () {
      state.pitchOffsetDeg = state.rawPitchDeg;
      state.pitchDeg = 0;
      updateHudUi();
      logMsg("Pitch zeroed at raw offset " + state.pitchOffsetDeg + " deg.");
    });

    onClick("btnWheelieOn", function () {
      state.wheelieOn = true;
      updateHudUi();
      sendControlState(state.rideMode, true);
    });

    onClick("btnWheelieOff", function () {
      state.wheelieOn = false;
      updateHudUi();
      sendControlState(state.rideMode, false);
    });

    onClick("btnSendHex", function () {
      var inp = byId("txHexInput");
      if (inp && inp.value) sendHexFrame(inp.value);
    });

    onClick("btnLoadLastFrame", function () {
      var inp = byId("txHexInput");
      if (!lastFrameHex) {
        logMsg("No 61B frame captured yet.");
        return;
      }
      if (inp) inp.value = lastFrameHex;
      logMsg("Loaded last 61B frame into TX input.");
    });

    onClick("btnClearLog", function () {
      setText("bleLog", "");
    });

    onClick("btnCopyLastFrame", function () {
      if (!lastFrameHex) {
        logMsg("No 61B frame captured yet.");
        return;
      }
      logMsg("LAST 61B FRAME: " + lastFrameHex);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(lastFrameHex).catch(function () {});
      }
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

    window.addEventListener("resize", refreshViewportSize);
    window.addEventListener("orientationchange", function () {
      setTimeout(refreshViewportSize, 200);
    });
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", refreshViewportSize);
    }
  }

  document.addEventListener("DOMContentLoaded", function () {
    initMap();
    initGps();
    bindEvents();
    updateHudUi();
    updateRouteStatsUi();
    logMsg("VTB Pegasus HUD " + APP_VERSION + " initialized (Route Breadcrumb + Fullscreen HUD).");
  });
})();
