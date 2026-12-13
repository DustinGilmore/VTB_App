(function () {
  "use strict";

  var STORAGE_KEY = "vtb_pegasus_hud_v10";

  var state = {
    viewMode: "full-map",
    camFacing: "environment",
    signalLeft: false,
    signalRight: false,
    highBeam: false,
    demoActive: false,
    demoTimer: null,
    demoTick: 0,

    ctrlDevice: null,
    ctrlNotifyChar: null,
    ctrlWriteChar: null,
    bmsDevice: null,
    bmsNotifyChar: null,
    bmsWriteChar: null,
    writesArmed: false,
    frameCount: 0,
    hexLogLines: [],
    lastCtrlBytes: null,
    lastBmsBytes: null,

    telemetry: {
      volts: 0.0,
      battAmps: 0.0,
      phaseAmps: 0,
      kw: 0.0,
      rpm: 0,
      speedMph: 0.0,
      socPct: null,
      ctrlTempF: null,
      motorTempF: null,
      pitchDeg: 0,
      wheelieActive: false,
      rideMode: "STANDBY",
      bmsConnected: false,
      bmsSocPct: null,
      bmsCellDeltaMv: null,
      bmsMosTempF: null,
      bmsCycles: null
    },

    config: {
      polePairs: 4,
      primaryRatio: 2.18,
      frontSprocket: 13,
      rearSprocket: 48,
      tireDiamIn: 24.5,
      units: "mph",
      mapStyle: "esri-dark",
      mapApiKey: "",
      mapCustomUrl: ""
    },

    tripMiles: 0.0,
    lastDistanceTs: null,
    gpsPaused: false,
    gpsWatchId: null,
    routeCoords: [],
    lastGpsLatLng: null,

    mediaStream: null,
    mediaRecorder: null,
    recordedChunks: [],
    isRecording: false,
    recStartTime: 0,
    recTimerInterval: null
  };

  var leafletMap = null;
  var activeTileLayer = null;
  var activeRefLayer = null;
  var leafletPolyline = null;
  var leafletMarker = null;

  var googleMap = null;
  var googlePolyline = null;
  var googleMarker = null;
  var googleScriptLoadedKey = "";
  var usingGoogleEngine = false;

  var GOOGLE_DARK_STYLES = [
    { elementType: "geometry", stylers: [{ color: "#0d111a" }] },
    { elementType: "labels.text.stroke", stylers: [{ color: "#0d111a" }] },
    { elementType: "labels.text.fill", stylers: [{ color: "#74839c" }] },
    { featureType: "road", elementType: "geometry", stylers: [{ color: "#1c2536" }] },
    { featureType: "road.highway", elementType: "geometry", stylers: [{ color: "#263652" }] },
    { featureType: "water", elementType: "geometry", stylers: [{ color: "#070b12" }] },
    { featureType: "poi", elementType: "labels", stylers: [{ visibility: "off" }] }
  ];

  function $(id) {
    return document.getElementById(id);
  }

  function loadSavedState() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY) || localStorage.getItem("vtb_pegasus_hud_v6");
      if (!raw) return;
      var parsed = JSON.parse(raw);
      if (parsed.config) {
        for (var k in parsed.config) {
          if (Object.prototype.hasOwnProperty.call(parsed.config, k)) {
            state.config[k] = parsed.config[k];
          }
        }
        if (!state.config.mapStyle || state.config.mapStyle === "dark") {
          state.config.mapStyle = "esri-dark";
        }
      }
      if (typeof parsed.tripMiles === "number" && isFinite(parsed.tripMiles)) {
        state.tripMiles = parsed.tripMiles;
      }
      if (Array.isArray(parsed.routeCoords)) {
        state.routeCoords = parsed.routeCoords;
      }
    } catch (e) {}
  }

  function saveState() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          config: state.config,
          tripMiles: state.tripMiles,
          routeCoords: state.routeCoords.slice(-2500)
        })
      );
    } catch (e) {}
  }

  function getFinalDriveRatio() {
    var primary = Math.max(0.1, Number(state.config.primaryRatio) || 2.18);
    var front = Math.max(1, Number(state.config.frontSprocket) || 13);
    var rear = Math.max(1, Number(state.config.rearSprocket) || 48);
    return primary * (rear / front);
  }

  function getTireCircumferenceMeters() {
    var diamIn = Math.max(5, Number(state.config.tireDiamIn) || 24.5);
    return diamIn * 0.0254 * Math.PI;
  }

  function computeWheelSpeedMph(motorMechanicalRpm) {
    var finalRatio = getFinalDriveRatio();
    var wheelRpm = motorMechanicalRpm / finalRatio;
    var circMeters = getTireCircumferenceMeters();
    return (wheelRpm * circMeters * 60) / 1609.344;
  }

  function syncGearingInputsToUI() {
    $("cfg-pole-pairs").value = state.config.polePairs;
    $("cfg-primary-ratio").value = state.config.primaryRatio;
    $("cfg-front-sprocket").value = state.config.frontSprocket;
    $("cfg-rear-sprocket").value = state.config.rearSprocket;
    $("cfg-tire-diam").value = state.config.tireDiamIn;
    $("cfg-units").value = state.config.units;
    $("cfg-map-style").value = state.config.mapStyle;
    $("cfg-map-apikey").value = state.config.mapApiKey;
    $("cfg-map-url").value = state.config.mapCustomUrl;
    updateGearingBanner();
  }

  function updateGearingBanner() {
    $("lbl-final-ratio").textContent = getFinalDriveRatio().toFixed(2) + " : 1";
    $("lbl-tire-circ").textContent = getTireCircumferenceMeters().toFixed(3) + " m";
    state.telemetry.speedMph = computeWheelSpeedMph(state.telemetry.rpm);
    renderTelemetry();
  }

  function estimate26sSoc(volts) {
    if (volts <= 78.0) return 0;
    if (volts >= 109.2) return 100;
    return Math.max(0, Math.min(100, Math.round(((volts - 78.0) / 31.2) * 100)));
  }

  function cToF(c) {
    return Math.round((c * 9) / 5 + 32);
  }

  function appendLogLine(text) {
    var ts = new Date().toTimeString().split(" ")[0];
    state.hexLogLines.push("[" + ts + "] " + text);
    if (state.hexLogLines.length > 150) state.hexLogLines.shift();
    var logEl = $("ble-hex-log");
    if (logEl) {
      logEl.textContent = state.hexLogLines.join("\n");
      logEl.scrollTop = logEl.scrollHeight;
    }
  }

  function formatBytesWithDiff(bytes, prevBytes) {
    var hex = [];
    var diffs = [];
    for (var i = 0; i < bytes.length; i++) {
      var h = bytes[i].toString(16).toUpperCase();
      if (h.length < 2) h = "0" + h;
      if (prevBytes && i < prevBytes.length && prevBytes[i] !== bytes[i]) {
        var ph = prevBytes[i].toString(16).toUpperCase();
        if (ph.length < 2) ph = "0" + ph;
        hex.push("[" + h + "]");
        diffs.push("B" + i + ":" + ph + "->" + h);
      } else {
        hex.push(h);
      }
    }
    var line = "(" + bytes.length + "B): " + hex.join(" ");
    if (diffs.length > 0 && diffs.length <= 12) line += " | d " + diffs.join(", ");
    return line;
  }

  function appendHexLog(prefix, bytes, prevBytes) {
    state.frameCount += 1;
    $("lbl-frame-count").textContent = String(state.frameCount);
    appendLogLine(prefix + " " + formatBytesWithDiff(bytes, prevBytes));
  }

  function parseVtbFocPacket(dataView) {
    var len = dataView.byteLength;
    var bytes = new Uint8Array(dataView.buffer, dataView.byteOffset, len);
    appendHexLog("CTRL RX", bytes, state.lastCtrlBytes);
    state.lastCtrlBytes = new Uint8Array(bytes);
    if (len < 61) return;

    var sum = 0;
    for (var i = 0; i < 56; i++) sum = (sum + bytes[i]) & 0xff;
    if (sum !== bytes[56]) return;

    var rawVolts = (bytes[8] << 8) | bytes[9];
    if (rawVolts < 400 || rawVolts > 1300) rawVolts = (bytes[10] << 8) | bytes[11];
    var volts = rawVolts / 10.0;

    var rawBattAmps = dataView.getInt16(16, false) / 10.0;
    var rawERpm = dataView.getUint16(18, false);
    var phaseAmps = dataView.getInt16(20, false);
    if (Math.abs(rawBattAmps) < 0.8 && rawERpm < 25) {
      rawBattAmps = 0.0;
      phaseAmps = 0;
    }

    var polePairs = Math.max(1, Number(state.config.polePairs) || 4);
    var mechRpm = Math.round(rawERpm / polePairs);
    var pitchDeg = dataView.getInt16(38, false);
    if (Math.abs(pitchDeg) > 180) pitchDeg = Math.round(pitchDeg / 10);

    var modeMap = { 0: "EASYGO", 1: "ECO", 2: "SPORT", 3: "RACE", 4: "BOOST" };
    var t = state.telemetry;
    t.volts = volts;
    t.battAmps = rawBattAmps;
    t.phaseAmps = phaseAmps;
    t.kw = Math.max(0, (volts * rawBattAmps) / 1000.0);
    t.rpm = mechRpm;
    t.speedMph = computeWheelSpeedMph(mechRpm);
    t.pitchDeg = pitchDeg;
    t.wheelieActive = Boolean((bytes[6] & 0x20) || bytes[7] === 1);
    t.rideMode = modeMap[bytes[46]] || "MODE " + bytes[46];
    t.ctrlTempF = cToF(bytes[48] - 66);
    t.motorTempF = cToF(bytes[50] - 66);
    t.socPct = (t.bmsConnected && typeof t.bmsSocPct === "number") ? t.bmsSocPct : estimate26sSoc(volts);

    accumulateTripDistance(t.speedMph);
    renderTelemetry();
  }

  function parsePegasusBmsPacket(dataView) {
    var len = dataView.byteLength;
    var bytes = new Uint8Array(dataView.buffer, dataView.byteOffset, len);
    appendHexLog("BMS RX", bytes, state.lastBmsBytes);
    state.lastBmsBytes = new Uint8Array(bytes);

    var t = state.telemetry;
    t.bmsConnected = true;

    if (len >= 24 && bytes[0] === 0xdd && bytes[1] === 0x03) {
      var packVolts = ((bytes[4] << 8) | bytes[5]) / 100.0;
      var packCurrent = dataView.getInt16(6, false) / 100.0;
      var soc = bytes[23];
      if (packVolts > 50 && packVolts < 130) t.volts = packVolts;
      if (Math.abs(packCurrent) < 500) t.battAmps = packCurrent;
      if (soc >= 0 && soc <= 100) {
        t.bmsSocPct = soc;
        t.socPct = soc;
      }
      t.bmsCycles = (bytes[12] << 8) | bytes[13];
      if (len >= 29) {
        var tempC = (((bytes[27] << 8) | bytes[28]) - 2731) / 10.0;
        if (tempC > -40 && tempC < 150) t.bmsMosTempF = cToF(tempC);
      }
    }
    renderTelemetry();
  }

  function accumulateTripDistance(speedMph) {
    var now = Date.now();
    if (state.lastDistanceTs && speedMph > 0.4) {
      var dtHours = (now - state.lastDistanceTs) / 3600000;
      if (dtHours > 0 && dtHours < 0.05) state.tripMiles += speedMph * dtHours;
    }
    state.lastDistanceTs = now;
  }

  function renderTelemetry() {
    var t = state.telemetry;
    var isKmh = state.config.units === "kmh";
    var dispSpeed = isKmh ? t.speedMph * 1.60934 : t.speedMph;
    var dispTrip = isKmh ? state.tripMiles * 1.60934 : state.tripMiles;

    $("hud-speed").textContent = String(Math.round(dispSpeed));
    $("hud-speed-unit").textContent = isKmh ? "KM/H" : "MPH";
    $("hud-batt").innerHTML = (typeof t.socPct === "number" ? t.socPct : "--") + "<small>%</small>";
    $("hud-trip").textContent = dispTrip.toFixed(1);
    $("hud-trip-unit").textContent = isKmh ? "KM" : "MI";

    $("val-volts").textContent = t.volts.toFixed(1) + " V";
    $("val-batt-amps").textContent = t.battAmps.toFixed(1) + " A";
    $("val-phase-amps").textContent = Math.round(t.phaseAmps) + " A";
    $("val-kw").textContent = t.kw.toFixed(1) + " kW";
    $("val-rpm").textContent = String(t.rpm);
    $("val-mode").textContent = t.rideMode;
    $("val-ctrl-temp").textContent = t.ctrlTempF !== null ? t.ctrlTempF + " F" : "-- F";
    $("val-motor-temp").textContent = t.motorTempF !== null ? t.motorTempF + " F" : "-- F";
    $("val-pitch").textContent = t.pitchDeg + " deg (" + (t.wheelieActive ? "ON" : "OFF") + ")";
    $("val-bms-delta").textContent = t.bmsCellDeltaMv !== null ? t.bmsCellDeltaMv + " mV" : "-- mV";
    $("val-bms-temp").textContent = t.bmsMosTempF !== null ? t.bmsMosTempF + " F" : "-- F";
    $("val-bms-cycles").textContent = t.bmsCycles !== null ? String(t.bmsCycles) : "--";
  }

  var COMMON_BLE_SERVICES = [
    0xffe0, 0xffe5, 0xfff0, 0xff00, 0x1800, 0x1801, 0x180a, 0x180f,
    "0000ffe0-0000-1000-8000-00805f9b34fb",
    "0000ffe5-0000-1000-8000-00805f9b34fb",
    "0000fff0-0000-1000-8000-00805f9b34fb",
    "0000ff00-0000-1000-8000-00805f9b34fb",
    "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
    "0000ae30-0000-1000-8000-00805f9b34fb",
    "0000fee7-0000-1000-8000-00805f9b34fb"
  ];

  function describeCharProps(p) {
    var list = [];
    if (p.read) list.push("R");
    if (p.write) list.push("W");
    if (p.writeWithoutResponse) list.push("WNR");
    if (p.notify) list.push("N");
    if (p.indicate) list.push("I");
    return list.join("/");
  }

  function subscribeNotifyList(list, idx, handlerFn, prefix) {
    if (idx >= list.length) return Promise.resolve();
    var c = list[idx];
    return c.startNotifications().then(function () {
      c.addEventListener("characteristicvaluechanged", function (ev) {
        handlerFn(ev.target.value);
      });
      appendLogLine("  SUBSCRIBED " + prefix + ": " + c.uuid);
      return subscribeNotifyList(list, idx + 1, handlerFn, prefix);
    }).catch(function () {
      return subscribeNotifyList(list, idx + 1, handlerFn, prefix);
    });
  }

  function scanServices(services, idx, notifyChars, writeHolder) {
    if (idx >= services.length) return Promise.resolve();
    var svc = services[idx];
    appendLogLine("  SVC: " + svc.uuid);
    return svc.getCharacteristics().then(function (chars) {
      for (var j = 0; j < chars.length; j++) {
        var c = chars[j];
        appendLogLine("    CHAR: " + c.uuid + " [" + describeCharProps(c.properties) + "]");
        if (c.properties.notify || c.properties.indicate) notifyChars.push(c);
        if ((c.properties.writeWithoutResponse || c.properties.write) && !writeHolder.char) {
          writeHolder.char = c;
        }
      }
      return scanServices(services, idx + 1, notifyChars, writeHolder);
    });
  }

  function connectBleRole(role) {
    if (!navigator.bluetooth) {
      alert("Web Bluetooth not available. Use Bluefy on iPhone or Chrome on Android.");
      return;
    }

    var selectedDevice = null;
    var devName = "BLE Device";
    var notifyChars = [];
    var writeHolder = { char: null };

    navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: COMMON_BLE_SERVICES
    }).then(function (device) {
      selectedDevice = device;
      devName = device.name || "Unnamed BLE";
      appendLogLine(role.toUpperCase() + " CONNECTING -> " + devName);
      return device.gatt.connect();
    }).then(function (server) {
      return server.getPrimaryServices();
    }).then(function (services) {
      return scanServices(services, 0, notifyChars, writeHolder);
    }).then(function () {
      var primaryNotify = notifyChars.length > 0 ? notifyChars[0] : null;
      if (role === "ctrl") {
        state.ctrlDevice = selectedDevice;
        state.ctrlNotifyChar = primaryNotify;
        state.ctrlWriteChar = writeHolder.char;
        $("pill-ctrl").textContent = "CTRL: ON";
        $("pill-ctrl").className = "status-pill online";

        selectedDevice.addEventListener("gattserverdisconnected", function () {
          appendLogLine("CTRL DISCONNECTED");
          $("pill-ctrl").textContent = "CTRL: OFF";
          $("pill-ctrl").className = "status-pill offline";
          state.ctrlNotifyChar = null;
          state.ctrlWriteChar = null;
        });
        return subscribeNotifyList(notifyChars, 0, parseVtbFocPacket, "CTRL");
      } else {
        state.bmsDevice = selectedDevice;
        state.bmsNotifyChar = primaryNotify;
        state.bmsWriteChar = writeHolder.char;
        state.telemetry.bmsConnected = true;
        $("pill-bms").textContent = "BMS: ON";
        $("pill-bms").className = "status-pill online";

        selectedDevice.addEventListener("gattserverdisconnected", function () {
          appendLogLine("BMS DISCONNECTED");
          state.telemetry.bmsConnected = false;
          $("pill-bms").textContent = "BMS: OFF";
          $("pill-bms").className = "status-pill offline";
          state.bmsNotifyChar = null;
          state.bmsWriteChar = null;
        });
        return subscribeNotifyList(notifyChars, 0, parsePegasusBmsPacket, "BMS");
      }
    }).catch(function (err) {
      if (err && err.name !== "NotFoundError") {
        appendLogLine(role.toUpperCase() + " ERROR: " + (err.message || String(err)));
        alert("BLE Error: " + (err.message || String(err)));
      }
    });
  }

  function sendInjectedHex() {
    if (!state.writesArmed) {
      alert("Arm BLE Writes first.");
      return;
    }
    var raw = $("tx-hex-input").value.trim();
    if (!raw) return;

    var tokens = raw.split(/[\s,]+/).filter(Boolean);
    var bytes = new Uint8Array(tokens.length);
    for (var i = 0; i < tokens.length; i++) {
      var val = parseInt(tokens[i], 16);
      if (isNaN(val) || val < 0 || val > 255) {
        alert("Invalid hex byte: " + tokens[i]);
        return;
      }
      bytes[i] = val;
    }

    var target = $("tx-target").value;
    var charObj = target === "bms" ? state.bmsWriteChar : state.ctrlWriteChar;
    if (!charObj) {
      alert("Target BLE device not connected or has no writable characteristic.");
      return;
    }

    var writeType = $("tx-write-type").value;
    var p = (writeType === "withoutResponse" && charObj.properties.writeWithoutResponse)
      ? charObj.writeValueWithoutResponse(bytes)
      : charObj.writeValue(bytes);

    p.then(function () {
      appendHexLog(target.toUpperCase() + " TX", bytes, null);
    }).catch(function (e) {
      appendLogLine("TX ERROR: " + (e && e.message ? e.message : String(e)));
    });
  }

  function toggleDemoMode() {
    if (state.demoActive) {
      clearInterval(state.demoTimer);
      state.demoActive = false;
      $("btn-demo-mode").textContent = "Start Bench Demo";
      $("pill-ctrl").textContent = "CTRL: OFF";
      $("pill-ctrl").className = "status-pill offline";
      $("pill-bms").textContent = "BMS: OFF";
      $("pill-bms").className = "status-pill offline";
      return;
    }

    state.demoActive = true;
    state.lastDistanceTs = Date.now();
    $("btn-demo-mode").textContent = "Stop Bench Demo";
    $("pill-ctrl").textContent = "CTRL: DEMO";
    $("pill-ctrl").className = "status-pill demo";
    $("pill-bms").textContent = "BMS: DEMO";
    $("pill-bms").className = "status-pill demo";

    state.demoTimer = setInterval(function () {
      state.demoTick += 1;
      var wave = (Math.sin(state.demoTick * 0.14) + 1) / 2;
      var rpm = Math.round(1200 + wave * 7400);
      var volts = 106.2 - wave * 2.4;
      var battAmps = Math.round((18 + wave * 265) * 10) / 10;

      var t = state.telemetry;
      t.volts = volts;
      t.battAmps = battAmps;
      t.phaseAmps = Math.round(battAmps * 2.2);
      t.kw = (volts * battAmps) / 1000.0;
      t.rpm = rpm;
      t.speedMph = computeWheelSpeedMph(rpm);
      t.bmsConnected = true;
      t.bmsSocPct = 92;
      t.socPct = 92;
      t.ctrlTempF = Math.round(98 + wave * 34);
      t.motorTempF = Math.round(112 + wave * 48);
      t.pitchDeg = Math.round(wave * 24);
      t.wheelieActive = t.pitchDeg > 16;
      t.rideMode = wave > 0.72 ? "BOOST" : wave > 0.4 ? "RACE" : "SPORT";
      t.bmsCellDeltaMv = 11;
      t.bmsMosTempF = 94;
      t.bmsCycles = 18;

      accumulateTripDistance(t.speedMph);
      renderTelemetry();
    }, 250);
  }

  function getTileConfig() {
    var style = state.config.mapStyle;
    var key = (state.config.mapApiKey || "").trim();
    var customUrl = (state.config.mapCustomUrl || "").trim();

    if (style === "mapbox-dark") {
      return {
        url: "https://api.mapbox.com/styles/v1/mapbox/dark-v11/tiles/512/{z}/{x}/{y}@2x?access_token=" + encodeURIComponent(key),
        maxZoom: 20,
        tileSize: 512,
        zoomOffset: -1
      };
    }
    if (style === "mapbox-sat") {
      return {
        url: "https://api.mapbox.com/styles/v1/mapbox/satellite-streets-v12/tiles/512/{z}/{x}/{y}@2x?access_token=" + encodeURIComponent(key),
        maxZoom: 20,
        tileSize: 512,
        zoomOffset: -1
      };
    }
    if (style === "stadia-dark") {
      return {
        url: "https://tiles.stadiamaps.com/tiles/alidade_smooth_dark/{z}/{x}/{y}{r}.png?api_key=" + encodeURIComponent(key),
        maxZoom: 20
      };
    }
    if (style === "custom" && customUrl) {
      return { url: customUrl.replace("{apikey}", encodeURIComponent(key)), maxZoom: 20 };
    }
    if (style === "satellite") {
      return {
        url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
        maxZoom: 19
      };
    }
    if (style === "street") {
      return { url: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", maxZoom: 19 };
    }
    return {
      url: "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
      refUrl: "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
      maxZoom: 16
    };
  }

  function loadGoogleMapsSdk(apiKey) {
    return new Promise(function (resolve, reject) {
      if (window.google && window.google.maps && googleScriptLoadedKey === apiKey) {
        resolve();
        return;
      }
      var existing = document.getElementById("gmaps-sdk-script");
      if (existing) existing.remove();
      var cbName = "__vtbGmapsReady_" + Date.now();
      window[cbName] = function () {
        googleScriptLoadedKey = apiKey;
        delete window[cbName];
        resolve();
      };
      var s = document.createElement("script");
      s.id = "gmaps-sdk-script";
      s.src = "https://maps.googleapis.com/maps/api/js?key=" + encodeURIComponent(apiKey) + "&callback=" + cbName;
      s.async = true;
      s.onerror = function () {
        reject(new Error("Failed to load Google Maps API script."));
      };
      document.head.appendChild(s);
    });
  }

  function initOrUpdateGoogleMap(isHybrid) {
    var key = (state.config.mapApiKey || "").trim();
    if (!key) {
      alert("Enter your Google Maps API Key first.");
      return Promise.resolve(false);
    }
    return loadGoogleMapsSdk(key).then(function () {
      usingGoogleEngine = true;
      $("map").classList.add("hidden");
      $("google-map").classList.remove("hidden");

      var startCenter = state.routeCoords.length
        ? { lat: state.routeCoords[state.routeCoords.length - 1][0], lng: state.routeCoords[state.routeCoords.length - 1][1] }
        : { lat: 38.2431, lng: -93.3824 };

      var mapOpts = {
        center: startCenter,
        zoom: 16,
        disableDefaultUI: true,
        mapTypeId: isHybrid ? "hybrid" : "roadmap",
        styles: isHybrid ? [] : GOOGLE_DARK_STYLES
      };

      if (!googleMap) {
        googleMap = new window.google.maps.Map($("google-map"), mapOpts);
        googlePolyline = new window.google.maps.Polyline({
          path: state.routeCoords.map(function (c) { return { lat: c[0], lng: c[1] }; }),
          geodesic: true,
          strokeColor: "#00e5ff",
          strokeOpacity: 0.95,
          strokeWeight: 5,
          map: googleMap
        });
        googleMarker = new window.google.maps.Marker({
          position: startCenter,
          map: googleMap,
          icon: {
            path: window.google.maps.SymbolPath.CIRCLE,
            scale: 8,
            fillColor: "#00e676",
            fillOpacity: 1,
            strokeColor: "#ffffff",
            strokeWeight: 2
          }
        });
      } else {
        googleMap.setOptions(mapOpts);
      }
      return true;
    }).catch(function (e) {
      alert(e && e.message ? e.message : String(e));
      return false;
    });
  }

  function applyMapLayer() {
    var style = state.config.mapStyle;
    var key = (state.config.mapApiKey || "").trim();

    if (style === "google-dark" || style === "google-hybrid") {
      return initOrUpdateGoogleMap(style === "google-hybrid");
    }
    if ((style === "mapbox-dark" || style === "mapbox-sat" || style === "stadia-dark") && !key) {
      alert("Enter your API key first.");
      return Promise.resolve(false);
    }

    usingGoogleEngine = false;
    $("google-map").classList.add("hidden");
    $("map").classList.remove("hidden");

    if (!leafletMap) return Promise.resolve(false);
    if (activeTileLayer) leafletMap.removeLayer(activeTileLayer);
    if (activeRefLayer) leafletMap.removeLayer(activeRefLayer);

    var cfg = getTileConfig();
    var opts = { maxZoom: cfg.maxZoom };
    if (cfg.tileSize) {
      opts.tileSize = cfg.tileSize;
      opts.zoomOffset = cfg.zoomOffset || 0;
    }
    activeTileLayer = L.tileLayer(cfg.url, opts).addTo(leafletMap);
    if (cfg.refUrl) {
      activeRefLayer = L.tileLayer(cfg.refUrl, { maxZoom: cfg.maxZoom }).addTo(leafletMap);
    }
    setTimeout(function () {
      leafletMap.invalidateSize();
    }, 60);
    return Promise.resolve(true);
  }

  function refreshActiveMapSize() {
    if (usingGoogleEngine && googleMap && window.google) {
      window.google.maps.event.trigger(googleMap, "resize");
      if (state.lastGpsLatLng) {
        googleMap.panTo({ lat: state.lastGpsLatLng[0], lng: state.lastGpsLatLng[1] });
      }
    } else if (leafletMap) {
      leafletMap.invalidateSize();
    }
  }

  function initMap() {
    if (typeof L !== "undefined") {
      var startCenter = state.routeCoords.length
        ? state.routeCoords[state.routeCoords.length - 1]
        : [38.2431, -93.3824];

      leafletMap = L.map("map", {
        center: startCenter,
        zoom: 15,
        zoomControl: false,
        attributionControl: false
      });

      leafletPolyline = L.polyline(state.routeCoords, {
        color: "#00e5ff",
        weight: 5,
        opacity: 0.95
      }).addTo(leafletMap);

      leafletMarker = L.circleMarker(startCenter, {
        radius: 8,
        color: "#ffffff",
        weight: 2,
        fillColor: "#00e676",
        fillOpacity: 1
      }).addTo(leafletMap);
    }
    applyMapLayer();
    startGpsWatch();
  }

  function haversineMiles(lat1, lon1, lat2, lon2) {
    var R = 3958.8;
    var dLat = ((lat2 - lat1) * Math.PI) / 180;
    var dLon = ((lon2 - lon1) * Math.PI) / 180;
    var a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function syncRouteToMaps(ll) {
    if (leafletMarker) leafletMarker.setLatLng(ll);
    if (leafletMap && !usingGoogleEngine) leafletMap.panTo(ll, { animate: true });
    if (leafletPolyline) leafletPolyline.setLatLngs(state.routeCoords);

    if (googleMap && googleMarker && googlePolyline) {
      var gPt = { lat: ll[0], lng: ll[1] };
      googleMarker.setPosition(gPt);
      if (usingGoogleEngine) googleMap.panTo(gPt);
      googlePolyline.setPath(
        state.routeCoords.map(function (c) { return { lat: c[0], lng: c[1] }; })
      );
    }
  }

  function startGpsWatch() {
    if (!navigator.geolocation) {
      $("pill-gps").textContent = "GPS: N/A";
      return;
    }

    state.gpsWatchId = navigator.geolocation.watchPosition(
      function (pos) {
        $("pill-gps").textContent = "GPS: LOCK";
        $("pill-gps").className = "status-pill online";

        var lat = pos.coords.latitude;
        var lng = pos.coords.longitude;
        var ll = [lat, lng];

        if (!state.ctrlNotifyChar && !state.demoActive && typeof pos.coords.speed === "number" && pos.coords.speed >= 0) {
          state.telemetry.speedMph = pos.coords.speed * 2.23694;
          renderTelemetry();
        }

        if (!state.gpsPaused) {
          if (state.lastGpsLatLng) {
            var d = haversineMiles(state.lastGpsLatLng[0], state.lastGpsLatLng[1], lat, lng);
            if (d > 0.002 && d < 1.0) {
              if (!state.ctrlNotifyChar && !state.demoActive) {
                state.tripMiles += d;
                renderTelemetry();
              }
              state.routeCoords.push(ll);
              saveState();
            }
          } else {
            state.routeCoords.push(ll);
          }
          state.lastGpsLatLng = ll;
        }
        syncRouteToMaps(ll);
      },
      function () {
        $("pill-gps").textContent = "GPS: OFF";
        $("pill-gps").className = "status-pill offline";
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 10000 }
    );
  }

  function exportGpx() {
    if (!state.routeCoords.length) {
      alert("No GPS route points recorded yet.");
      return;
    }
    var trkpts = state.routeCoords
      .map(function (pt) {
        return '      <trkpt lat="' + pt[0].toFixed(6) + '" lon="' + pt[1].toFixed(6) + '"></trkpt>';
      })
      .join("\n");

    var gpx =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<gpx version="1.1" creator="VTB Pegasus HUD">\n' +
      "  <trk><name>Surron Ultra Bee VTB Ride</name><trkseg>\n" +
      trkpts +
      "\n  </trkseg></trk>\n</gpx>";

    var blob = new Blob([gpx], { type: "application/gpx+xml" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = "vtb-route-" + Date.now() + ".gpx";
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); }, 3000);
  }

  function stopCameraTracks() {
    if (state.mediaStream) {
      state.mediaStream.getTracks().forEach(function (track) { track.stop(); });
      state.mediaStream = null;
    }
  }

  function startCamera(facingMode) {
    stopCameraTracks();
    var video = $("camera-video");
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
    navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: facingMode }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    }).then(function (stream) {
      state.mediaStream = stream;
      video.srcObject = stream;
      return video.play();
    }).catch(function () {});
  }

  function drawRacingOverlay(ctx, w, h) {
    var t = state.telemetry;
    var isKmh = state.config.units === "kmh";
    var speedVal = Math.round(isKmh ? t.speedMph * 1.60934 : t.speedMph);
    var speedUnit = isKmh ? "KM/H" : "MPH";

    var leftRailEl = $("rail-left");
    var rightRailEl = $("rail-right");
    var leftRailW = leftRailEl ? leftRailEl.getBoundingClientRect().width : 72;
    var rightRailW = rightRailEl ? rightRailEl.getBoundingClientRect().width : 72;

    var isSplit = state.viewMode === "split";
    var leftInset = isSplit ? 8 : leftRailW + 8;
    var rightInset = rightRailW + 8;
    var safeW = Math.max(180, w - leftInset - rightInset);
    var centerX = leftInset + safeW / 2;

    var topH = 34;
    ctx.fillStyle = "rgba(7, 10, 16, 0.78)";
    ctx.fillRect(0, 0, w, topH);
    ctx.strokeStyle = "rgba(0, 229, 255, 0.45)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, topH);
    ctx.lineTo(w, topH);
    ctx.stroke();

    ctx.textBaseline = "middle";
    ctx.font = "800 11px -apple-system, BlinkMacSystemFont, sans-serif";

    if (state.signalLeft && Math.floor(Date.now() / 350) % 2 === 0) {
      ctx.fillStyle = "#00e676";
      ctx.textAlign = "left";
      ctx.fillText("L", leftInset, topH / 2);
    }

    var rightFlags = [];
    if (state.highBeam) rightFlags.push("HI-BEAM");
    if (state.signalRight && Math.floor(Date.now() / 350) % 2 === 0) rightFlags.push("R");
    if (rightFlags.length) {
      ctx.fillStyle = state.signalRight ? "#00e676" : "#448aff";
      ctx.textAlign = "right";
      ctx.fillText(rightFlags.join(" "), w - rightInset, topH / 2);
    }

    ctx.fillStyle = "#00e5ff";
    ctx.textAlign = "center";
    var recTag = state.isRecording ? " REC" : "";
    var topSummary = isSplit
      ? t.rideMode + " | " + t.volts.toFixed(1) + "V" + recTag
      : "VTB MAX | " + t.rideMode + " | " + t.volts.toFixed(1) + "V | " + new Date().toLocaleTimeString() + recTag;
    ctx.fillText(topSummary, centerX, topH / 2, safeW - 60);
    ctx.textAlign = "left";

    var cols = [
      { label: speedUnit, val: String(speedVal), color: "#ffffff" },
      { label: "POWER", val: t.kw.toFixed(1) + " kW", color: "#00e5ff" },
      { label: "PACK/PHASE", val: t.battAmps.toFixed(0) + "A/" + t.phaseAmps + "A", color: "#ffab00" },
      { label: "BATTERY", val: t.socPct !== null ? t.socPct + "%" : "--", color: "#00e676" },
      { label: "CTRL/MOT", val: (t.ctrlTempF || "--") + "/" + (t.motorTempF || "--") + "F", color: "#f3f6fc" },
      { label: "PITCH", val: t.pitchDeg + " deg", color: t.wheelieActive ? "#ff1744" : "#8b98b0" }
    ];

    if (isSplit) {
      var barH = 84;
      var y0 = h - barH;
      ctx.fillStyle = "rgba(7, 10, 16, 0.84)";
      ctx.fillRect(0, y0, w, barH);
      ctx.beginPath();
      ctx.moveTo(0, y0);
      ctx.lineTo(w, y0);
      ctx.stroke();

      var cellW = safeW / 3;
      var rowH = barH / 2;
      for (var i = 0; i < cols.length; i++) {
        var r = Math.floor(i / 3);
        var c = i % 3;
        var cx = leftInset + c * cellW + cellW / 2;
        var ry = y0 + r * rowH;

        ctx.textAlign = "center";
        ctx.fillStyle = "#8b98b0";
        ctx.font = "700 8px -apple-system, BlinkMacSystemFont, sans-serif";
        ctx.fillText(cols[i].label, cx, ry + 12, cellW - 6);

        ctx.fillStyle = cols[i].color;
        ctx.font = "900 13px -apple-system, BlinkMacSystemFont, sans-serif";
        ctx.fillText(cols[i].val, cx, ry + 28, cellW - 6);
      }
      ctx.textAlign = "left";
    } else {
      var fullBarH = 58;
      var fy0 = h - fullBarH;
      ctx.fillStyle = "rgba(7, 10, 16, 0.82)";
      ctx.fillRect(0, fy0, w, fullBarH);
      ctx.beginPath();
      ctx.moveTo(0, fy0);
      ctx.lineTo(w, fy0);
      ctx.stroke();

      var colW = safeW / cols.length;
      for (var j = 0; j < cols.length; j++) {
        var fcx = leftInset + colW * j + colW / 2;
        ctx.textAlign = "center";
        ctx.fillStyle = "#8b98b0";
        ctx.font = "700 9px -apple-system, BlinkMacSystemFont, sans-serif";
        ctx.fillText(cols[j].label, fcx, fy0 + 17, colW - 6);

        ctx.fillStyle = cols[j].color;
        ctx.font = "900 15px -apple-system, BlinkMacSystemFont, sans-serif";
        ctx.fillText(cols[j].val, fcx, fy0 + 40, colW - 6);
      }
      ctx.textAlign = "left";
    }
  }

  function startCanvasRenderLoop() {
    var canvas = $("hud-canvas");
    var video = $("camera-video");
    var ctx = canvas.getContext("2d");

    function frame() {
      var rect = canvas.getBoundingClientRect();
      var targetW = Math.max(300, Math.round(rect.width || 640));
      var targetH = Math.max(240, Math.round(rect.height || 360));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      ctx.fillStyle = "#070a0f";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      if (video.readyState >= 2 && video.videoWidth > 0) {
        var vw = video.videoWidth;
        var vh = video.videoHeight;
        var scale = Math.max(canvas.width / vw, canvas.height / vh);
        var dw = vw * scale;
        var dh = vh * scale;
        var dx = (canvas.width - dw) / 2;
        var dy = (canvas.height - dh) / 2;

        ctx.save();
        if (state.camFacing === "user") {
          ctx.translate(canvas.width, 0);
          ctx.scale(-1, 1);
        }
        ctx.drawImage(video, dx, dy, dw, dh);
        ctx.restore();
      } else {
        var leftRailEl = $("rail-left");
        var rightRailEl = $("rail-right");
        var lW = state.viewMode === "split" ? 8 : (leftRailEl ? leftRailEl.getBoundingClientRect().width : 72) + 8;
        var rW = (rightRailEl ? rightRailEl.getBoundingClientRect().width : 72) + 8;
        var visCenterX = lW + Math.max(120, canvas.width - lW - rW) / 2;

        ctx.fillStyle = "#8b98b0";
        ctx.font = "700 12px -apple-system, BlinkMacSystemFont, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("CAMERA STANDBY", visCenterX, canvas.height / 2 - 8);
        ctx.fillText("RACING OVERLAY ACTIVE", visCenterX, canvas.height / 2 + 10);
        ctx.textAlign = "left";
      }

      drawRacingOverlay(ctx, canvas.width, canvas.height);
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }

  function getSupportedRecordingMime() {
    var candidates = [
      "video/mp4;codecs=avc1",
      "video/mp4",
      "video/webm;codecs=vp9",
      "video/webm;codecs=vp8",
      "video/webm"
    ];
    if (typeof MediaRecorder === "undefined") return "";
    for (var i = 0; i < candidates.length; i++) {
      if (MediaRecorder.isTypeSupported(candidates[i])) return candidates[i];
    }
    return "";
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function toggleVideoRecording() {
    if (state.isRecording) {
      if (state.mediaRecorder && state.mediaRecorder.state !== "inactive") state.mediaRecorder.stop();
      state.isRecording = false;
      clearInterval(state.recTimerInterval);
      $("btn-record").classList.remove("recording");
      $("btn-record").textContent = "REC";
      return;
    }

    if (state.viewMode === "full-map") setViewMode("split");

    var canvas = $("hud-canvas");
    if (!canvas.captureStream) {
      alert("Canvas video capture is not supported in this browser.");
      return;
    }

    var stream = canvas.captureStream(30);
    var mime = getSupportedRecordingMime();
    state.recordedChunks = [];

    try {
      state.mediaRecorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    } catch (e) {
      alert("Unable to start video recorder: " + e.message);
      return;
    }

    state.mediaRecorder.ondataavailable = function (ev) {
      if (ev.data && ev.data.size > 0) state.recordedChunks.push(ev.data);
    };

    state.mediaRecorder.onstop = function () {
      var finalType = mime || "video/webm";
      var ext = finalType.indexOf("mp4") !== -1 ? "mp4" : "webm";
      var blob = new Blob(state.recordedChunks, { type: finalType });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = "vtb-racing-hud-" + Date.now() + "." + ext;
      a.click();
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    };

    state.mediaRecorder.start(500);
    state.isRecording = true;
    state.recStartTime = Date.now();
    $("btn-record").classList.add("recording");
    $("btn-record").textContent = "00:00";

    state.recTimerInterval = setInterval(function () {
      var secs = Math.floor((Date.now() - state.recStartTime) / 1000);
      $("btn-record").textContent = pad2(Math.floor(secs / 60)) + ":" + pad2(secs % 60);
    }, 500);
  }

  function setViewMode(mode) {
    state.viewMode = mode;
    document.body.classList.remove("mode-full-map", "mode-full-cam", "mode-split");
    document.body.classList.add("mode-" + mode);

    var label = "MAP";
    if (mode === "split") label = "SPLIT";
    if (mode === "full-cam") label = "CAM";
    $("btn-view-mode").textContent = label;

    if ((mode === "full-cam" || mode === "split") && !state.mediaStream) {
      startCamera(state.camFacing);
    }
    setTimeout(refreshActiveMapSize, 80);
  }

  function cycleViewMode() {
    if (state.viewMode === "full-map") setViewMode("split");
    else if (state.viewMode === "split") setViewMode("full-cam");
    else setViewMode("full-map");
  }

  function lockLandscapeOrientation() {
    if (screen.orientation && screen.orientation.lock) {
      screen.orientation.lock("landscape").catch(function () {});
    }
  }

  function bindEvents() {
    $("btn-force-landscape").addEventListener("click", lockLandscapeOrientation);

    $("btn-signal-left").addEventListener("click", function () {
      state.signalLeft = !state.signalLeft;
      if (state.signalLeft) state.signalRight = false;
      $("btn-signal-left").classList.toggle("active", state.signalLeft);
      $("btn-signal-right").classList.toggle("active", state.signalRight);
    });

    $("btn-signal-right").addEventListener("click", function () {
      state.signalRight = !state.signalRight;
      if (state.signalRight) state.signalLeft = false;
      $("btn-signal-right").classList.toggle("active", state.signalRight);
      $("btn-signal-left").classList.toggle("active", state.signalLeft);
    });

    $("btn-high-beam").addEventListener("click", function () {
      state.highBeam = !state.highBeam;
      $("btn-high-beam").classList.toggle("active", state.highBeam);
    });

    $("btn-view-mode").addEventListener("click", cycleViewMode);

    $("btn-cam-lens").addEventListener("click", function () {
      state.camFacing = state.camFacing === "environment" ? "user" : "environment";
      $("btn-cam-lens").textContent = state.camFacing === "environment" ? "REAR" : "FRONT";
      startCamera(state.camFacing);
    });

    $("btn-record").addEventListener("click", toggleVideoRecording);

    $("btn-settings").addEventListener("click", function () {
      $("settings-backdrop").classList.remove("hidden");
      $("settings-drawer").classList.remove("hidden");
    });

    function closeSettings() {
      $("settings-backdrop").classList.add("hidden");
      $("settings-drawer").classList.add("hidden");
    }

    $("btn-close-settings").addEventListener("click", closeSettings);
    $("settings-backdrop").addEventListener("click", closeSettings);

    var tabBtns = document.querySelectorAll(".tab-btn");
    for (var ti = 0; ti < tabBtns.length; ti++) {
      (function (btn) {
        btn.addEventListener("click", function () {
          for (var j = 0; j < tabBtns.length; j++) tabBtns[j].classList.remove("active");
          var panels = document.querySelectorAll(".tab-panel");
          for (var k = 0; k < panels.length; k++) panels[k].classList.remove("active");
          btn.classList.add("active");
          $(btn.getAttribute("data-tab")).classList.add("active");
        });
      })(tabBtns[ti]);
    }

    $("btn-connect-ctrl").addEventListener("click", function () { connectBleRole("ctrl"); });
    $("btn-connect-bms").addEventListener("click", function () { connectBleRole("bms"); });
    $("btn-demo-mode").addEventListener("click", toggleDemoMode);

    var gearInputs = [
      "cfg-pole-pairs", "cfg-primary-ratio", "cfg-front-sprocket",
      "cfg-rear-sprocket", "cfg-tire-diam", "cfg-units"
    ];
    for (var gi = 0; gi < gearInputs.length; gi++) {
      $(gearInputs[gi]).addEventListener("change", function () {
        state.config.polePairs = Number($("cfg-pole-pairs").value) || 4;
        state.config.primaryRatio = Number($("cfg-primary-ratio").value) || 2.18;
        state.config.frontSprocket = Number($("cfg-front-sprocket").value) || 13;
        state.config.rearSprocket = Number($("cfg-rear-sprocket").value) || 48;
        state.config.tireDiamIn = Number($("cfg-tire-diam").value) || 24.5;
        state.config.units = $("cfg-units").value;
        saveState();
        updateGearingBanner();
      });
    }

    $("btn-apply-map").addEventListener("click", function () {
      state.config.mapStyle = $("cfg-map-style").value;
      state.config.mapApiKey = $("cfg-map-apikey").value;
      state.config.mapCustomUrl = $("cfg-map-url").value;
      saveState();
      applyMapLayer();
    });

    $("btn-route-pause").addEventListener("click", function () {
      state.gpsPaused = !state.gpsPaused;
      $("btn-route-pause").textContent = state.gpsPaused ? "Resume GPS Track" : "Pause GPS Track";
    });

    $("btn-route-clear").addEventListener("click", function () {
      state.tripMiles = 0.0;
      state.routeCoords = [];
      state.lastGpsLatLng = null;
      if (leafletPolyline) leafletPolyline.setLatLngs([]);
      if (googlePolyline) googlePolyline.setPath([]);
      saveState();
      renderTelemetry();
    });

    $("btn-export-gpx").addEventListener("click", exportGpx);

    $("chk-arm-writes").addEventListener("change", function (ev) {
      state.writesArmed = Boolean(ev.target.checked);
      $("btn-send-hex").disabled = !state.writesArmed;
    });

    $("btn-send-hex").addEventListener("click", sendInjectedHex);

    $("btn-copy-log").addEventListener("click", function () {
      var text = state.hexLogLines.join("\n") || "No BLE packets logged yet.";
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          alert("Copied full BLE hex log to clipboard.");
        });
      }
    });

    $("btn-clear-log").addEventListener("click", function () {
      state.hexLogLines = [];
      state.frameCount = 0;
      $("lbl-frame-count").textContent = "0";
      $("ble-hex-log").textContent = "Log cleared.";
    });

    window.addEventListener("resize", refreshActiveMapSize);
  }

  loadSavedState();
  syncGearingInputsToUI();
  renderTelemetry();
  bindEvents();
  initMap();
  startCanvasRenderLoop();
  lockLandscapeOrientation();
})();
