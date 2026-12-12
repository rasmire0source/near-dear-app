// =========================================================================
// 0. SERVER CONFIG (WEB vs. CAPACITOR ANDROID APK)
// =========================================================================
const DEPLOYED_SERVER_URL = "https://near-dear-map.onrender.com";
const isNativeApp = Boolean(
  window.Capacitor &&
  typeof window.Capacitor.isNativePlatform === "function" &&
  window.Capacitor.isNativePlatform()
);

const socket =
  typeof io === "function"
    ? isNativeApp
      ? io(DEPLOYED_SERVER_URL, { reconnection: true, reconnectionDelay: 1500 })
      : io({ reconnection: true, reconnectionDelay: 1500 })
    : null;

// =========================================================================
// 1. BRIGHT GOOGLE-STYLE STREET MAP + HYBRID TOGGLE
// =========================================================================
const layers = [
  {
    name: "Streets",
    tile: L.tileLayer("https://mt1.google.com/vt/lyrs=m&x={x}&y={y}&z={z}", {
      maxZoom: 20,
      attribution: "Map data &copy; Google"
    })
  },
  {
    name: "Hybrid",
    tile: L.tileLayer("https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}", {
      maxZoom: 20,
      attribution: "Imagery &copy; Google"
    })
  }
];
let layerIdx = 0;

const map = L.map("map", { zoomControl: false }).setView([18.5289, 73.8744], 16);
layers[0].tile.addTo(map);

// =========================================================================
// 2. STATE, STORAGE, STEPS & OFFLINE BUFFER
// =========================================================================
const STORAGE_KEY = "neardear_d3_session";
const LOGS_KEY = "neardear_d3_logs";
const BUFFER_KEY = "neardear_d3_buffer";
const DAILY_STATS_KEY = "neardear_d3_stats";

function getTodayDateKey() {
  return new Date().toISOString().slice(0, 10);
}

function safeParseJson(raw, fallback) {
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch (_) {
    return fallback;
  }
}

let dailyStats = safeParseJson(localStorage.getItem(DAILY_STATS_KEY), null);
if (!dailyStats || dailyStats.date !== getTodayDateKey()) {
  dailyStats = { date: getTodayDateKey(), totalMeters: 0, steps: 0 };
  localStorage.setItem(DAILY_STATS_KEY, JSON.stringify(dailyStats));
}

let session = safeParseJson(localStorage.getItem(STORAGE_KEY), null);
let routeLogs = safeParseJson(localStorage.getItem(LOGS_KEY), []).filter(
  (p) => p && new Date(p.timestamp).toISOString().slice(0, 10) === getTodayDateKey()
);
let offlineBuffer = safeParseJson(localStorage.getItem(BUFFER_KEY), []);

let watchId = null;
let wakeLock = null;
let backgroundGeoRunning = false;
let batteryLevel = null;
let lastGeocoded = null;
let currentStreet = "Locating street...";
let lastRouteFetch = 0;
let hasCenteredFirstFix = false;
let hasHardwarePedometer = false;

const members = {};
const markers = {};
let trailLine = null;
let friendRouteLine = null;
let scrubberMarker = null;

function byId(id) {
  return document.getElementById(id);
}

function showToast(msg, isSos = false) {
  const stack = byId("toastStack");
  if (!stack) return;
  const el = document.createElement("div");
  el.className = `toast ${isSos ? "sos" : ""}`;
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => el.remove(), isSos ? 8500 : 4000);
}

function playSosAlarm() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.6);
  } catch (_) {}
}

function addTimelineEvent(message, ts = Date.now(), isSos = false) {
  const feed = byId("timelineFeed");
  if (!feed) return;
  const empty = feed.querySelector(".empty-tl");
  if (empty) empty.remove();
  const div = document.createElement("div");
  div.className = `feed-card ${isSos ? "sos" : ""}`;
  div.innerHTML = `<strong>${message}</strong><div class="feed-time">${new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</div>`;
  feed.prepend(div);
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function getStreetName(lat, lng) {
  if (!navigator.onLine) return `${lat.toFixed(5)}, ${lng.toFixed(5)} (Offline)`;
  if (lastGeocoded && haversineMeters(lat, lng, lastGeocoded.lat, lastGeocoded.lng) < 60) {
    return currentStreet;
  }
  lastGeocoded = { lat, lng };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&zoom=18`,
      { signal: controller.signal }
    );
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      const a = data.address || {};
      const parts = [
        a.amenity || a.building || a.road,
        a.neighbourhood || a.suburb || a.quarter,
        a.city || a.town || a.village
      ].filter(Boolean);
      currentStreet = parts.length
        ? parts.join(", ")
        : data.display_name || `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    }
  } catch (_) {
    currentStreet = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  }
  return currentStreet;
}

function refreshStatsUI() {
  const kmNum = (dailyStats.totalMeters / 1000).toFixed(2);
  const stepsTxt = dailyStats.steps.toLocaleString();
  if (byId("valTotalDist")) byId("valTotalDist").textContent = kmNum;
  if (byId("valStepCount")) byId("valStepCount").textContent = stepsTxt;
  if (byId("tlDist")) byId("tlDist").textContent = `${kmNum} km`;
  if (byId("tlSteps")) byId("tlSteps").textContent = stepsTxt;
  if (byId("valBattery") && batteryLevel != null) {
    byId("valBattery").textContent = `${batteryLevel}%`;
  }
}

function renderDayTimeline() {
  const scrubber = byId("dayScrubber");
  const feed = byId("timelineFeed");
  if (!scrubber || !feed || routeLogs.length === 0) return;

  scrubber.max = String(routeLogs.length - 1);
  scrubber.value = String(routeLogs.length - 1);

  if (routeLogs.length > 1) {
    if (trailLine) map.removeLayer(trailLine);
    trailLine = L.polyline(
      routeLogs.map((p) => [p.lat, p.lng]),
      { color: "#14B8A6", weight: 4, opacity: 0.65, dashArray: "6, 6" }
    ).addTo(map);
  }

  const stops = [];
  for (const pt of routeLogs) {
    const last = stops[stops.length - 1];
    if (last && last.address === pt.address) {
      last.endTime = pt.timestamp;
      last.steps = pt.steps || last.steps;
    } else {
      stops.push({
        address: pt.address,
        startTime: pt.timestamp,
        endTime: pt.timestamp,
        steps: pt.steps || 0
      });
    }
  }

  feed.innerHTML = [...stops]
    .reverse()
    .map((s) => {
      const t1 = new Date(s.startTime).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const t2 = new Date(s.endTime).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const timeRange = t1 === t2 ? t1 : `${t1} - ${t2}`;
      return `<div class="feed-card"><strong>${s.address}</strong><div class="feed-time">${timeRange} &bull; ${Number(s.steps || 0).toLocaleString()} steps</div></div>`;
    })
    .join("");
}

async function updateRoadRoute() {
  if (!session || !navigator.onLine) return;
  const self = members[session.userId];
  const friends = Object.values(members).filter((m) => m.userId !== session.userId);
  if (!self || friends.length === 0) return;

  const friend = friends[0];
  if (Date.now() - lastRouteFetch < 15000) return;
  lastRouteFetch = Date.now();

  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${self.lng},${self.lat};${friend.lng},${friend.lat}?overview=full&geometries=geojson`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      const route = data.routes && data.routes[0];
      if (route) {
        const roadKm = (route.distance / 1000).toFixed(1);
        const mins = Math.max(1, Math.round(route.duration / 60));
        if (byId("fhSubMeta")) {
          byId("fhSubMeta").textContent = `${roadKm} km away • ${mins} min drive • ${friend.speedKmh} km/h`;
        }
        const latLngs = route.geometry.coordinates.map(([lng, lat]) => [lat, lng]);
        if (friendRouteLine) map.removeLayer(friendRouteLine);
        friendRouteLine = L.polyline(latLngs, { color: "#14B8A6", weight: 5, opacity: 0.9 }).addTo(map);
      }
    }
  } catch (_) {}
}

function upsertPin(member) {
  if (!member || !Number.isFinite(member.lat) || !Number.isFinite(member.lng)) return;
  const isSelf = session && member.userId === session.userId;
  const initial = (member.name || "?").trim().charAt(0).toUpperCase();
  const label = isSelf ? "Me" : member.name;

  const html = `
    <div class="pin-wrap">
      <div class="pin-circle ${isSelf ? "" : "friend"} ${member.sos ? "sos" : ""}">${initial}</div>
      <div class="pin-tag">${label}</div>
    </div>
  `;
  const icon = L.divIcon({ className: "", html, iconSize: [0, 0] });

  if (markers[member.userId]) {
    markers[member.userId].setLatLng([member.lat, member.lng]);
    markers[member.userId].setIcon(icon);
  } else {
    markers[member.userId] = L.marker([member.lat, member.lng], { icon }).addTo(map);
  }
}

function updateDeckHud() {
  if (!session) return;
  const self = members[session.userId];
  const friends = Object.values(members).filter((m) => m.userId !== session.userId);

  if (self && byId("selfStreet")) {
    byId("selfStreet").textContent = `You: ${self.address || "Locating..."}`;
  }

  if (friends.length === 0) {
    byId("waitingBox")?.classList.remove("hidden");
    byId("btnZoomFriend")?.classList.add("hidden");
    byId("btnFitBoth")?.classList.add("hidden");
    if (byId("fhHeaderText")) byId("fhHeaderText").textContent = `${session.name} • Live`;
    if (byId("fhStreet") && self) byId("fhStreet").textContent = self.address || "Locating street...";
    if (byId("fhSubMeta") && self) byId("fhSubMeta").textContent = `Moving at ${self.speedKmh} km/h • Updated just now`;
    return;
  }

  const f = friends[0];
  byId("waitingBox")?.classList.add("hidden");
  byId("btnZoomFriend")?.classList.remove("hidden");
  byId("btnFitBoth")?.classList.remove("hidden");
  if (byId("fhHeaderText")) byId("fhHeaderText").textContent = `Tracking ${f.name} • ${f.online ? "Live" : "Offline"}`;
  if (byId("fhStreet")) byId("fhStreet").textContent = f.address || "Acquiring street...";
  if (byId("fhSubMeta")) byId("fhSubMeta").textContent = `Moving at ${f.speedKmh} km/h • Battery ${f.battery != null ? f.battery + "%" : "--"}`;
  if (byId("valBattery") && f.battery != null) byId("valBattery").textContent = `${f.battery}%`;
}

function flushOfflineBuffer() {
  if (!session || offlineBuffer.length === 0 || !navigator.onLine || !socket || !socket.connected) return;
  const batch = offlineBuffer.slice(0, 500);
  socket.emit("offline_batch", { roomCode: session.room, points: batch });
  offlineBuffer = offlineBuffer.slice(500);
  localStorage.setItem(BUFFER_KEY, JSON.stringify(offlineBuffer));
  if (offlineBuffer.length > 0) setTimeout(flushOfflineBuffer, 400);
}

async function onLocationUpdate(lat, lng, speedMs) {
  if (!session || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
  const speedKmh = speedMs && speedMs > 0 ? Math.round(speedMs * 3.6) : 0;
  const street = await getStreetName(lat, lng);

  const prev = routeLogs[routeLogs.length - 1];
  const movedMeters = prev ? haversineMeters(prev.lat, prev.lng, lat, lng) : 0;
  let shouldLog = false;

  if (!prev || movedMeters >= 20) {
    shouldLog = true;
    if (prev && movedMeters < 5000) {
      dailyStats.totalMeters += movedMeters;
      if (!hasHardwarePedometer && speedKmh >= 1 && speedKmh <= 7) {
        dailyStats.steps += Math.round(movedMeters * 1.32);
      }
      localStorage.setItem(DAILY_STATS_KEY, JSON.stringify(dailyStats));
    }
  }

  const isOnlineNow = Boolean(navigator.onLine && socket && socket.connected);

  const pt = {
    roomCode: session.room,
    userId: session.userId,
    name: session.name,
    lat,
    lng,
    speedKmh,
    battery: batteryLevel,
    steps: dailyStats.steps,
    address: street,
    logToHistory: shouldLog,
    online: isOnlineNow ? 1 : 0,
    timestamp: Date.now()
  };

  if (shouldLog) {
    routeLogs.push(pt);
    if (routeLogs.length > 2000) routeLogs = routeLogs.slice(-2000);
    localStorage.setItem(LOGS_KEY, JSON.stringify(routeLogs));
    renderDayTimeline();
  }

  refreshStatsUI();
  members[session.userId] = pt;
  upsertPin(pt);
  updateDeckHud();
  updateRoadRoute();

  if (!hasCenteredFirstFix) {
    hasCenteredFirstFix = true;
    map.setView([lat, lng], 16);
  }

  if (isOnlineNow) {
    socket.emit("location_update", pt);
    if (offlineBuffer.length > 0) flushOfflineBuffer();
  } else if (shouldLog) {
    offlineBuffer.push(pt);
    if (offlineBuffer.length > 2000) offlineBuffer = offlineBuffer.slice(-2000);
    localStorage.setItem(BUFFER_KEY, JSON.stringify(offlineBuffer));
  }
}

function getInviteLink() {
  const code = session ? session.room : "SAFE-381";
  const base = isNativeApp ? DEPLOYED_SERVER_URL : window.location.origin;
  return `${base}/t/${encodeURIComponent(code)}`;
}

function shareWhatsApp() {
  if (!session) return;
  const text = `Join my live safety circle on Near Dear (Room: ${session.room}): ${getInviteLink()}`;
  window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank");
}

function startBackgroundGeolocation() {
  if (!isNativeApp || backgroundGeoRunning) return;
  if (!window.Capacitor || typeof window.Capacitor.registerPlugin !== "function") return;
  try {
    const BackgroundGeolocation = window.Capacitor.registerPlugin("BackgroundGeolocation");
    BackgroundGeolocation.start(
      {
        backgroundTitle: "Near Dear Safety Active",
        backgroundMessage: "Running in background — tracking location & steps",
        requestPermissions: true,
        stale: false,
        distanceFilter: 15
      },
      (loc, err) => {
        if (!err && loc) onLocationUpdate(loc.latitude, loc.longitude, loc.speed);
      }
    );
    backgroundGeoRunning = true;
  } catch (_) {}
}

function stopBackgroundGeolocation() {
  if (!isNativeApp || !backgroundGeoRunning) return;
  try {
    if (window.Capacitor && typeof window.Capacitor.registerPlugin === "function") {
      window.Capacitor.registerPlugin("BackgroundGeolocation").stop();
    }
  } catch (_) {}
  backgroundGeoRunning = false;
}

function startTrackingSession() {
  if (!session) return;
  hasCenteredFirstFix = false;
  byId("joinSheet")?.classList.add("hidden");
  byId("circleSheet")?.classList.remove("hidden");
  byId("btnTopInvite")?.classList.remove("hidden");

  const badge = byId("topRoomBadge");
  if (badge) {
    badge.textContent = session.room;
    badge.classList.remove("hidden");
  }

  refreshStatsUI();
  renderDayTimeline();

  if ("wakeLock" in navigator && navigator.wakeLock && typeof navigator.wakeLock.request === "function") {
    navigator.wakeLock.request("screen").then((wl) => { wakeLock = wl; }).catch(() => {});
  }

  if (socket && navigator.onLine) {
    socket.emit("join_room", { roomCode: session.room, userId: session.userId, name: session.name });
  }

  if (isNativeApp) {
    startBackgroundGeolocation();
  } else if ("geolocation" in navigator) {
    navigator.geolocation.getCurrentPosition(
      (p) => onLocationUpdate(p.coords.latitude, p.coords.longitude, p.coords.speed),
      () => {},
      { enableHighAccuracy: false, maximumAge: 30000, timeout: 8000 }
    );
    if (watchId === null) {
      watchId = navigator.geolocation.watchPosition(
        (p) => onLocationUpdate(p.coords.latitude, p.coords.longitude, p.coords.speed),
        (err) => showToast(`GPS notice: ${err.message}`),
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 }
      );
    }
  }
}

function bindUiEvents() {
  if (byId("btnMapLayer")) {
    byId("btnMapLayer").onclick = () => {
      try { map.removeLayer(layers[layerIdx].tile); } catch (_) {}
      layerIdx = (layerIdx + 1) % layers.length;
      layers[layerIdx].tile.addTo(map);
      if (byId("layerLabel")) byId("layerLabel").textContent = layers[layerIdx].name;
    };
  }

  if (byId("btnNewCode")) {
    byId("btnNewCode").onclick = () => {
      if (byId("inputRoom")) byId("inputRoom").value = "SAFE-" + Math.floor(100 + Math.random() * 900);
    };
  }

  if (byId("btnStartShare")) {
    byId("btnStartShare").onclick = () => {
      const name = (byId("inputName")?.value || "").trim() || "Me";
      const room = (byId("inputRoom")?.value || "").trim().toUpperCase() || ("SAFE-" + Math.floor(100 + Math.random() * 900));
      if (typeof DeviceMotionEvent !== "undefined" && typeof DeviceMotionEvent.requestPermission === "function") {
        DeviceMotionEvent.requestPermission().catch(() => {});
      }
      session = { userId: "u_" + Math.random().toString(36).substring(2, 9), name, room };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
      startTrackingSession();
    };
  }

  if (byId("btnLeave")) {
    byId("btnLeave").onclick = () => {
      if (!confirm("End live safety session?")) return;
      stopBackgroundGeolocation();
      if (watchId !== null && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchId);
        watchId = null;
      }
      if (wakeLock && typeof wakeLock.release === "function") wakeLock.release().catch(() => {});
      if (session && socket) socket.emit("manual_disconnect", { roomCode: session.room, userId: session.userId });
      localStorage.removeItem(STORAGE_KEY);
      session = null;
      byId("circleSheet")?.classList.add("hidden");
      byId("btnTopInvite")?.classList.add("hidden");
      byId("topRoomBadge")?.classList.add("hidden");
      byId("joinSheet")?.classList.remove("hidden");
    };
  }

  if (byId("btnTopInvite")) byId("btnTopInvite").onclick = shareWhatsApp;
  if (byId("btnShareWa")) byId("btnShareWa").onclick = shareWhatsApp;

  if (byId("btnCopyLink")) {
    byId("btnCopyLink").onclick = () => {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        navigator.clipboard.writeText(getInviteLink()).catch(() => {});
      }
      showToast("Invite link copied!");
    };
  }

  if (byId("btnCheckIn")) {
    byId("btnCheckIn").onclick = () => {
      if (!session) return;
      const msg = `${session.name} checked in: Safe at ${currentStreet}`;
      addTimelineEvent(msg, Date.now(), false);
      if (socket && navigator.onLine) {
        socket.emit("station_alert", { roomCode: session.room, message: msg, timestamp: Date.now() });
      }
      showToast("Safe check-in sent!");
    };
  }

  if (byId("btnZoomFriend")) {
    byId("btnZoomFriend").onclick = () => {
      const f = Object.values(members).find((m) => !session || m.userId !== session.userId);
      if (f) map.setView([f.lat, f.lng], 17);
    };
  }

  if (byId("btnRecenter")) {
    byId("btnRecenter").onclick = () => {
      if (session && members[session.userId]) {
        const me = members[session.userId];
        map.setView([me.lat, me.lng], 17);
      }
    };
  }

  if (byId("btnFitBoth")) {
    byId("btnFitBoth").onclick = () => {
      const coords = Object.values(members).map((m) => [m.lat, m.lng]);
      if (coords.length > 1) map.fitBounds(coords, { padding: [80, 80] });
    };
  }

  if (byId("dayScrubber")) {
    byId("dayScrubber").addEventListener("input", (e) => {
      const pt = routeLogs[Number(e.target.value)];
      if (!pt) return;
      if (byId("scrubberTime")) {
        byId("scrubberTime").textContent = new Date(pt.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      }
      if (scrubberMarker) map.removeLayer(scrubberMarker);
      scrubberMarker = L.circleMarker([pt.lat, pt.lng], { radius: 7, color: "#14B8A6", fillColor: "#0B111E", fillOpacity: 1 }).addTo(map);
      map.setView([pt.lat, pt.lng], 17);
    });
  }

  if (byId("btnExportGpx")) {
    byId("btnExportGpx").onclick = () => {
      const pts = routeLogs.map((p) => `<trkpt lat="${p.lat}" lon="${p.lng}"><time>${new Date(p.timestamp).toISOString()}</time></trkpt>`).join("\n");
      const gpx = `<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1"><trk><trkseg>${pts}</trkseg></trk></gpx>`;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([gpx], { type: "application/gpx+xml" }));
      a.download = `near-dear-${getTodayDateKey()}.gpx`;
      a.click();
    };
  }

  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.onclick = () => {
      const v = btn.dataset.view;
      document.querySelectorAll("[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === v));
      document.querySelectorAll(".dview").forEach((el) => el.classList.toggle("active", el.id === `view-${v}`));
    };
  });

  const track = byId("sosSliderTrack");
  const thumb = byId("sosThumb");
  const label = byId("sosSliderLabel");
  if (track && thumb) {
    let dragging = false;
    let startX = 0;

    thumb.addEventListener("pointerdown", (e) => {
      dragging = true;
      startX = e.clientX;
      thumb.setPointerCapture(e.pointerId);
    });

    thumb.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const maxSlide = track.clientWidth - thumb.clientWidth - 10;
      const delta = Math.max(0, Math.min(maxSlide, e.clientX - startX));
      thumb.style.transform = `translateX(${delta}px)`;
      if (delta >= maxSlide * 0.88) {
        dragging = false;
        thumb.style.transform = `translateX(${maxSlide}px)`;
        if (session) {
          const self = members[session.userId] || {};
          addTimelineEvent(`SOS SENT: ${session.name} near ${currentStreet}`, Date.now(), true);
          if (socket && navigator.onLine) {
            socket.emit("sos_trigger", {
              roomCode: session.room,
              userId: session.userId,
              name: session.name,
              address: currentStreet,
              lat: self.lat,
              lng: self.lng
            });
          }
          showToast("SOS Emergency Alert Sent!", true);
          if (label) label.textContent = "SOS Sent!";
          setTimeout(() => {
            thumb.style.transform = "translateX(0px)";
            if (label) label.textContent = "Slide for SOS";
          }, 3000);
        }
      }
    });

    thumb.addEventListener("pointerup", () => {
      if (!dragging) return;
      dragging = false;
      thumb.style.transform = "translateX(0px)";
    });
  }
}

window.addEventListener("online", () => {
  if (byId("connDot")) byId("connDot").className = "status-dot online";
  if (session && socket && !socket.connected) socket.connect();
  flushOfflineBuffer();
});

window.addEventListener("offline", () => {
  if (byId("connDot")) byId("connDot").className = "status-dot offline";
});

if (socket) {
  socket.on("connect", () => {
    if (byId("connDot")) byId("connDot").className = "status-dot online";
    if (session) {
      socket.emit("join_room", { roomCode: session.room, userId: session.userId, name: session.name });
      flushOfflineBuffer();
    }
  });

  socket.on("disconnect", () => {
    if (byId("connDot")) byId("connDot").className = "status-dot offline";
  });

  socket.on("room_snapshot", ({ members: list }) => {
    if (!Array.isArray(list)) return;
    list.forEach((m) => {
      const item = {
        userId: m.user_id,
        name: m.name,
        lat: m.lat,
        lng: m.lng,
        speedKmh: m.speed_kmh || 0,
        battery: m.battery,
        steps: m.steps || 0,
        address: m.address || "Locating...",
        sos: m.sos,
        online: m.online,
        updatedAt: m.updated_at
      };
      members[item.userId] = item;
      upsertPin(item);
    });
    updateDeckHud();
    updateRoadRoute();
  });

  socket.on("member_moved", (m) => {
    if (!m || !m.userId) return;
    members[m.userId] = m;
    upsertPin(m);
    updateDeckHud();
    updateRoadRoute();
  });

  socket.on("sos_alert", (alert) => {
    if (!alert) return;
    const text = `SOS ALERT: ${alert.name} near ${alert.address}`;
    addTimelineEvent(text, alert.timestamp, true);
    showToast(text, true);
    playSosAlarm();
    if (alert.lat && alert.lng) map.setView([alert.lat, alert.lng], 17);
  });

  socket.on("station_alert", (alert) => {
    if (!alert) return;
    addTimelineEvent(alert.message, alert.timestamp, false);
    showToast(alert.message, false);
  });

  socket.on("member_offline", ({ userId, lastSeen }) => {
    if (members[userId]) {
      members[userId].online = 0;
      members[userId].updatedAt = lastSeen;
      updateDeckHud();
    }
  });

  socket.on("member_left", ({ userId }) => {
    if (markers[userId]) {
      map.removeLayer(markers[userId]);
      delete markers[userId];
    }
    delete members[userId];
    updateDeckHud();
  });
}

if ("getBattery" in navigator && typeof navigator.getBattery === "function") {
  navigator.getBattery().then((bat) => {
    batteryLevel = Math.round(bat.level * 100);
    refreshStatsUI();
    bat.addEventListener("levelchange", () => {
      batteryLevel = Math.round(bat.level * 100);
      refreshStatsUI();
    });
  }).catch(() => {});
}

if ("ondevicemotion" in window) {
  let lastStepTime = 0;
  let lastMag = 9.8;
  window.addEventListener("devicemotion", (event) => {
    if (!session) return;
    const acc = event.accelerationIncludingGravity;
    if (!acc || acc.x == null) return;
    hasHardwarePedometer = true;
    const mag = Math.sqrt(acc.x * acc.x + acc.y * acc.y + acc.z * acc.z);
    const delta = Math.abs(mag - lastMag);
    lastMag = mag;
    const now = Date.now();
    if (delta > 1.8 && delta < 8.0 && now - lastStepTime > 350) {
      lastStepTime = now;
      dailyStats.steps += 1;
      localStorage.setItem(DAILY_STATS_KEY, JSON.stringify(dailyStats));
      refreshStatsUI();
    }
  });
}

if ("serviceWorker" in navigator && !isNativeApp) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

const match = window.location.pathname.match(/\/t\/([^/]+)/i);
if (match && !session && byId("inputRoom")) {
  byId("inputRoom").value = decodeURIComponent(match[1]).toUpperCase();
}

if (byId("connDot")) {
  byId("connDot").className = `status-dot ${navigator.onLine ? "online" : "offline"}`;
}

bindUiEvents();
if (session) startTrackingSession();