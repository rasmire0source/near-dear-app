// Clear any old Service Worker cache so phones always load the latest code
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.getRegistrations().then((regs) => {
    regs.forEach((r) => r.unregister());
  }).catch(() => {});
}

document.addEventListener("DOMContentLoaded", () => {
  const socket = typeof io === "function" ? io({ reconnection: true, reconnectionDelay: 1500 }) : null;

  const STATIONS_CACHE_KEY = "neardear_all_india_stations_v1";
  const STATIONS_GEOJSON_URL = "https://cdn.jsdelivr.net/gh/datameet/railways@master/stations.json";
  const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

  const STORAGE_KEY = "neardear_session_v3";
  const LOGS_KEY = "neardear_eod_logs_v3";
  const BUFFER_KEY = "neardear_offline_buffer_v3";
  const CHAT_KEY = "neardear_chat_v3";

  const FALLBACK_STATIONS = [
    { code: "PUNE", name: "Pune Junction", lat: 18.5289, lng: 73.8744 },
    { code: "SVJR", name: "Shivajinagar", lat: 18.5322, lng: 73.8453 },
    { code: "LNL",  name: "Lonavala", lat: 18.7485, lng: 73.4072 },
    { code: "KYN",  name: "Kalyan Junction", lat: 19.2356, lng: 73.1305 },
    { code: "CSMT", name: "CSMT Mumbai", lat: 18.9398, lng: 72.8355 },
    { code: "SC",   name: "Secunderabad Junction", lat: 17.4344, lng: 78.5013 },
    { code: "VSKP", name: "Visakhapatnam Junction", lat: 17.7219, lng: 83.2896 },
    { code: "BAM",  name: "Brahmapur", lat: 19.3075, lng: 84.7963 },
    { code: "BBS",  name: "Bhubaneswar", lat: 20.2665, lng: 85.8433 }
  ];

  let STATIONS = [...FALLBACK_STATIONS];
  let globalNearbyStations = [];

  const byId = (id) => document.getElementById(id);
  const todayStr = () => new Date().toISOString().slice(0, 10);
  const safeJson = (raw, fb) => { try { return JSON.parse(raw) ?? fb; } catch (_) { return fb; } };
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pruneOldChats = (list) => (Array.isArray(list) ? list : []).filter((m) => m && Number(m.ts) >= Date.now() - SEVEN_DAYS_MS);

  // Use sessionStorage so each browser tab has its own unique userId
  let session = safeJson(sessionStorage.getItem(STORAGE_KEY), null);
  let eodLogs = safeJson(localStorage.getItem(LOGS_KEY), []).filter(
    (p) => p && new Date(p.timestamp).toISOString().slice(0, 10) === todayStr()
  );
  let offlineBuffer = safeJson(localStorage.getItem(BUFFER_KEY), []);
  let chatHistory = pruneOldChats(safeJson(localStorage.getItem(CHAT_KEY), []));
  localStorage.setItem(CHAT_KEY, JSON.stringify(chatHistory));

  let watchId = null;
  let wakeLock = null;
  let lastAnnouncedStation = null;
  let latestOwnPoint = null;
  let scrubberMarker = null;
  let hasCenteredSelf = false;

  const liveMembers = {};
  const memberTrails = {};
  const trailPolylines = {};
  const friendMarkers = {};

  let chatMode = "room";
  let activeDmUserId = "";
  let unreadChatCount = 0;

  let followingUserId = null;
  let followRouteLine = null;
  let lastFollowRouteFetch = 0;

  let railsOverlayVisible = false;
  let currentPlaceName = "";
  let currentRailLine = "";
  let lastGeocodePos = null;
  let lastGeocodeTime = 0;
  let lastRailQueryPos = null;
  let lastRailQueryTime = 0;

  // =========================================================================
  // 1. MAP: ONLY STREETS & HYBRID + RAILS OVERLAY
  // =========================================================================
  const streetsLayer = L.tileLayer("https://mt1.google.com/vt/lyrs=m&x={x}&y={y}&z={z}", {
    maxZoom: 20, attribution: "Map data &copy; Google"
  });
  const hybridLayer = L.tileLayer("https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}", {
    maxZoom: 20, attribution: "Imagery &copy; Google"
  });
  const railwayTrackOverlay = L.tileLayer("https://{s}.tiles.openrailwaymap.org/standard/{z}/{x}/{y}.png", {
    maxZoom: 19, opacity: 0.92, attribution: "&copy; OpenRailwayMap"
  });

  const map = L.map("map", { zoomControl: true }).setView([18.5289, 73.8744], 14);
  streetsLayer.addTo(map);
  const stationGeofenceLayer = L.layerGroup().addTo(map);

  function setMapStyle(style) {
    map.removeLayer(streetsLayer);
    map.removeLayer(hybridLayer);
    if (style === "hybrid") {
      hybridLayer.addTo(map);
      byId("btnMapHybrid").classList.add("active");
      byId("btnMapStreets").classList.remove("active");
    } else {
      streetsLayer.addTo(map);
      byId("btnMapStreets").classList.add("active");
      byId("btnMapHybrid").classList.remove("active");
    }
    if (railsOverlayVisible) railwayTrackOverlay.bringToFront();
  }

  byId("btnMapStreets").onclick = () => setMapStyle("streets");
  byId("btnMapHybrid").onclick = () => setMapStyle("hybrid");

  function setRailsOverlay(show) {
    if (show && !railsOverlayVisible) {
      railwayTrackOverlay.addTo(map);
      railwayTrackOverlay.bringToFront();
      railsOverlayVisible = true;
    } else if (!show && railsOverlayVisible) {
      map.removeLayer(railwayTrackOverlay);
      railsOverlayVisible = false;
    }
    const btn = byId("btnToggleRails");
    btn.classList.toggle("active", railsOverlayVisible);
    btn.textContent = railsOverlayVisible ? "Rails: ON" : "Rails: OFF";
  }

  byId("btnToggleRails").onclick = () => setRailsOverlay(!railsOverlayVisible);

  // =========================================================================
  // 2. GEO, STATIONS & NON-BLOCKING LOCATION / RAIL LOOKUP
  // =========================================================================
  function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function calcPathMeters(points) {
    let total = 0;
    for (let i = 1; i < points.length; i++) {
      const d = haversineMeters(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng);
      if (d < 5000) total += d;
    }
    return total;
  }

  function showToast(msg) {
    const stack = byId("toastStack");
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => el.remove(), 4500);
  }

  function renderVisibleStationGeofences() {
    stationGeofenceLayer.clearLayers();
    if (map.getZoom() < 10) return;
    const bounds = map.getBounds().pad(0.15);
    const combined = [...globalNearbyStations, ...STATIONS];
    const seen = new Set();
    let count = 0;
    for (const st of combined) {
      const key = `${st.lat.toFixed(3)},${st.lng.toFixed(3)}`;
      if (seen.has(key)) continue;
      if (bounds.contains([st.lat, st.lng])) {
        seen.add(key);
        L.circle([st.lat, st.lng], { radius: 500, color: "#F59E0B", weight: 1.2, fillOpacity: 0.06 })
          .addTo(stationGeofenceLayer)
          .bindPopup(`<strong>${escapeHtml(st.name)} ${st.code ? `(${escapeHtml(st.code)})` : ""}</strong><br/>500m Station Geofence`);
        if (++count >= 100) break;
      }
    }
  }
  map.on("moveend", renderVisibleStationGeofences);

  async function loadAllIndiaStations() {
    const cached = localStorage.getItem(STATIONS_CACHE_KEY);
    if (cached) {
      const parsed = safeJson(cached, []);
      if (parsed.length > 500) { STATIONS = parsed; renderVisibleStationGeofences(); return; }
    }
    try {
      const res = await fetch(STATIONS_GEOJSON_URL);
      if (!res.ok) return;
      const geojson = await res.json();
      const parsedStations = [];
      for (const f of geojson.features || []) {
        if (!f.geometry || !Array.isArray(f.geometry.coordinates)) continue;
        const [lng, lat] = f.geometry.coordinates;
        const props = f.properties || {};
        const code = (props.code || props.station_code || "").trim().toUpperCase();
        const name = (props.name || props.station_name || code).trim();
        if (code && Number.isFinite(lat) && Number.isFinite(lng)) parsedStations.push({ code, name, lat, lng });
      }
      if (parsedStations.length > 500) {
        STATIONS = parsedStations;
        try { localStorage.setItem(STATIONS_CACHE_KEY, JSON.stringify(parsedStations)); } catch (_) {}
        renderVisibleStationGeofences();
      }
    } catch (_) {}
  }

  // Non-blocking background reverse-geocoding (never stalls pin or socket broadcast)
  async function refreshPlaceNameInBackground(lat, lng) {
    if (!navigator.onLine) return;
    const moved = lastGeocodePos ? haversineMeters(lat, lng, lastGeocodePos.lat, lastGeocodePos.lng) : 9999;
    if (moved < 300 && Date.now() - lastGeocodeTime < 25000) return;
    lastGeocodePos = { lat, lng };
    lastGeocodeTime = Date.now();
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&zoom=14`, {
        signal: controller.signal
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        const a = data.address || {};
        const parts = [a.suburb || a.town || a.village || a.road, a.city || a.county || a.state_district, a.state].filter(Boolean);
        currentPlaceName = parts.length ? [...new Set(parts)].join(", ") : (data.display_name || "");
        if (currentPlaceName) {
          byId("teleLocation").textContent = `Location: ${currentPlaceName}`;
          if (latestOwnPoint && session) {
            latestOwnPoint.placeName = currentPlaceName;
            liveMembers[session.userId] = latestOwnPoint;
            upsertMapPin(latestOwnPoint);
            renderFriendsList();
            if (socket && socket.connected) socket.emit("location_update", latestOwnPoint);
          }
        }
      }
    } catch (_) {}
  }

  async function fetchNearbyRailsAndStations(lat, lng) {
    if (!navigator.onLine) return;
    const moved = lastRailQueryPos ? haversineMeters(lat, lng, lastRailQueryPos.lat, lastRailQueryPos.lng) : 99999;
    if (moved < 4000 && Date.now() - lastRailQueryTime < 35000) return;
    lastRailQueryPos = { lat, lng };
    lastRailQueryTime = Date.now();
    try {
      const q = `[out:json][timeout:10];(node["railway"~"station|halt"](around:15000,${lat},${lng});way["railway"="rail"](around:400,${lat},${lng}););out center 35;`;
      const res = await fetch("https://overpass-api.de/api/interpreter", { method: "POST", body: "data=" + encodeURIComponent(q) });
      if (!res.ok) return;
      const data = await res.json();
      const found = [];
      let detectedRail = "";
      for (const el of data.elements || []) {
        const tags = el.tags || {};
        if (el.type === "node" && (tags.railway === "station" || tags.railway === "halt") && tags.name) {
          found.push({ code: (tags.ref || tags["railway:ref"] || "").toUpperCase(), name: tags.name, lat: el.lat, lng: el.lon });
        } else if (el.type === "way" && tags.railway === "rail" && !detectedRail) {
          detectedRail = tags.name || tags.operator || (tags.electrified ? "Electrified Rail Track" : "Active Rail Track");
        }
      }
      if (found.length > 0) { globalNearbyStations = found; renderVisibleStationGeofences(); }
      if (detectedRail) {
        currentRailLine = detectedRail;
        byId("teleRailLine").textContent = `Rail: ${currentRailLine}`;
        byId("teleRailLine").classList.remove("hidden");
      }
    } catch (_) {}
  }

  function findNearestStation(lat, lng) {
    const pool = [...globalNearbyStations, ...STATIONS];
    let nearest = pool[0];
    let minDist = Infinity;
    for (const st of pool) {
      if (Math.abs(st.lat - lat) > 0.6 || Math.abs(st.lng - lng) > 0.6) continue;
      const d = haversineMeters(lat, lng, st.lat, st.lng);
      if (d < minDist) { minDist = d; nearest = st; }
    }
    if (minDist === Infinity) {
      for (const st of pool) {
        const d = haversineMeters(lat, lng, st.lat, st.lng);
        if (d < minDist) { minDist = d; nearest = st; }
      }
    }
    return { station: nearest, distanceMeters: minDist };
  }

  function triggerArrivalAlert(name, station) {
    const label = station.code ? `${station.name} (${station.code})` : station.name;
    const msg = `${name} arrived at ${label}`;
    showToast(msg);
    const feed = byId("arrivalFeed");
    if (feed.querySelector(".empty-msg")) feed.innerHTML = "";
    const item = document.createElement("div");
    item.className = "list-card";
    item.innerHTML = `<strong>${escapeHtml(msg)}</strong><div class="meta-line">${new Date().toLocaleTimeString()}</div>`;
    feed.prepend(item);
  }

  // =========================================================================
  // 3. COVERED PATH TRAILS & SHORTEST-PATH FOLLOW
  // =========================================================================
  function updateCoveredTrail(userId, lat, lng, isSelf) {
    if (!memberTrails[userId]) memberTrails[userId] = [];
    const trail = memberTrails[userId];
    const last = trail[trail.length - 1];
    if (!last || haversineMeters(last[0], last[1], lat, lng) >= 12) {
      trail.push([lat, lng]);
      if (trail.length > 1500) trail.shift();
    }
    if (trail.length > 1) {
      if (trailPolylines[userId]) {
        trailPolylines[userId].setLatLngs(trail);
      } else {
        trailPolylines[userId] = L.polyline(trail, {
          color: isSelf ? "#16A34A" : "#0D9488", weight: 4, opacity: 0.82, dashArray: "7, 7"
        }).addTo(map);
      }
    }
  }

  function startFollowing(userId) {
    if (!session || userId === session.userId || !liveMembers[userId]) return;
    followingUserId = userId;
    lastFollowRouteFetch = 0;
    byId("followBanner").classList.remove("hidden");
    byId("followText").textContent = `Following ${liveMembers[userId].name} • Calculating shortest path...`;
    updateFollowRoute(true);
    renderFriendsList();
  }

  function stopFollowing() {
    followingUserId = null;
    if (followRouteLine) { map.removeLayer(followRouteLine); followRouteLine = null; }
    byId("followBanner").classList.add("hidden");
    renderFriendsList();
  }

  async function updateFollowRoute(force = false) {
    if (!followingUserId || !latestOwnPoint) return;
    const target = liveMembers[followingUserId];
    if (!target || !Number.isFinite(target.lat)) { stopFollowing(); return; }
    if (!force && Date.now() - lastFollowRouteFetch < 8000) return;
    lastFollowRouteFetch = Date.now();

    const straightKm = (haversineMeters(latestOwnPoint.lat, latestOwnPoint.lng, target.lat, target.lng) / 1000).toFixed(2);
    try {
      const url = `https://router.project-osrm.org/route/v1/driving/${latestOwnPoint.lng},${latestOwnPoint.lat};${target.lng},${target.lat}?overview=full&geometries=geojson`;
      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        const route = data.routes && data.routes[0];
        if (route) {
          const km = (route.distance / 1000).toFixed(2);
          const mins = Math.max(1, Math.round(route.duration / 60));
          const latLngs = route.geometry.coordinates.map(([lng, lat]) => [lat, lng]);
          if (followRouteLine) followRouteLine.setLatLngs(latLngs);
          else followRouteLine = L.polyline(latLngs, { color: "#2563EB", weight: 5, opacity: 0.92 }).addTo(map);
          byId("followText").textContent = `Following ${target.name} • ${km} km • ${mins} min`;
          if (force) map.fitBounds(followRouteLine.getBounds(), { padding: [70, 70] });
          return;
        }
      }
    } catch (_) {}

    const fallback = [[latestOwnPoint.lat, latestOwnPoint.lng], [target.lat, target.lng]];
    if (followRouteLine) followRouteLine.setLatLngs(fallback);
    else followRouteLine = L.polyline(fallback, { color: "#2563EB", weight: 4, dashArray: "6, 6" }).addTo(map);
    byId("followText").textContent = `Following ${target.name} • ${straightKm} km (Direct)`;
  }

  byId("btnStopFollow").onclick = stopFollowing;

  // =========================================================================
  // 4. CHAT (ROOM + PERSONAL DM, 7-DAY AUTO-DELETE)
  // =========================================================================
  function updateUnreadBadges() {
    ["navChatUnread", "mobChatUnread"].forEach((id) => {
      const el = byId(id);
      el.textContent = String(unreadChatCount);
      el.classList.toggle("hidden", unreadChatCount === 0);
    });
  }

  function refreshDmDropdown() {
    const sel = byId("dmRecipientSelect");
    const others = Object.values(liveMembers).filter((m) => !session || m.userId !== session.userId);
    if (others.length === 0) {
      sel.innerHTML = `<option value="">Waiting for companions...</option>`;
      activeDmUserId = "";
      return;
    }
    if (!others.some((m) => m.userId === activeDmUserId)) activeDmUserId = others[0].userId;
    sel.innerHTML = others
      .map((m) => `<option value="${escapeHtml(m.userId)}" ${m.userId === activeDmUserId ? "selected" : ""}>${escapeHtml(m.name)}</option>`)
      .join("");
  }

  function renderChatMessages() {
    const box = byId("chatMessages");
    if (!session) {
      box.innerHTML = `<div class="empty-msg">Connect to a room to start chatting. Messages auto-delete after 7 days.</div>`;
      return;
    }
    chatHistory = pruneOldChats(chatHistory);
    const filtered = chatHistory.filter((msg) => {
      if (msg.room !== session.room) return false;
      if (chatMode === "room") return msg.type === "room";
      if (!activeDmUserId) return false;
      return msg.type === "dm" && (
        (msg.fromId === session.userId && msg.toId === activeDmUserId) ||
        (msg.fromId === activeDmUserId && msg.toId === session.userId)
      );
    });

    if (filtered.length === 0) {
      box.innerHTML = chatMode === "room"
        ? `<div class="empty-msg">No room messages in the last 7 days. Say hello to ${escapeHtml(session.room)}!</div>`
        : `<div class="empty-msg">${activeDmUserId ? "No private messages yet. Only you and this person see this chat." : "Waiting for a companion to join for Personal DM."}</div>`;
      return;
    }

    box.innerHTML = filtered.map((m) => {
      const isMe = m.fromId === session.userId;
      const time = new Date(m.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const dmTag = m.type === "dm" ? `<span class="dm-badge">Private</span>` : "";
      return `
        <div class="msg-bubble ${isMe ? "me" : ""}">
          <div class="msg-meta"><strong>${isMe ? "You" : escapeHtml(m.fromName)}</strong> ${dmTag} <span>${time}</span></div>
          <div>${escapeHtml(m.text)}</div>
        </div>
      `;
    }).join("");
    box.scrollTop = box.scrollHeight;
  }

  function openPersonalDm(userId) {
    chatMode = "dm";
    activeDmUserId = userId;
    byId("btnChatRoom").classList.remove("active");
    byId("btnChatDm").classList.add("active");
    byId("dmRecipientRow").classList.remove("hidden");
    refreshDmDropdown();
    switchTab("chat");
    renderChatMessages();
    byId("chatInput").focus();
  }

  byId("btnChatRoom").onclick = () => {
    chatMode = "room";
    byId("btnChatRoom").classList.add("active");
    byId("btnChatDm").classList.remove("active");
    byId("dmRecipientRow").classList.add("hidden");
    renderChatMessages();
  };

  byId("btnChatDm").onclick = () => {
    chatMode = "dm";
    byId("btnChatRoom").classList.remove("active");
    byId("btnChatDm").classList.add("active");
    byId("dmRecipientRow").classList.remove("hidden");
    refreshDmDropdown();
    renderChatMessages();
  };

  byId("dmRecipientSelect").addEventListener("change", (e) => {
    activeDmUserId = e.target.value;
    renderChatMessages();
  });

  byId("chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    if (!session || !socket) { showToast("Connect to a room first"); return; }
    const input = byId("chatInput");
    const text = input.value.trim();
    if (!text) return;

    if (chatMode === "dm") {
      const target = liveMembers[activeDmUserId];
      if (!target) { showToast("Select a companion for Personal DM"); return; }
      socket.emit("chat_message", {
        id: Date.now() + "_" + Math.random().toString(36).slice(2, 6),
        room: session.room, type: "dm",
        fromId: session.userId, fromName: session.name,
        toId: target.userId, toName: target.name, text, ts: Date.now()
      });
    } else {
      socket.emit("chat_message", {
        id: Date.now() + "_" + Math.random().toString(36).slice(2, 6),
        room: session.room, type: "room",
        fromId: session.userId, fromName: session.name, text, ts: Date.now()
      });
    }
    input.value = "";
  });

  // =========================================================================
  // 5. SOCKET.IO LIVE SYNC
  // =========================================================================
  function updateNetworkUI() {
    const online = Boolean(navigator.onLine && socket && socket.connected);
    const badge = byId("netBadge");
    badge.className = `status-chip ${online ? "online" : "offline"}`;
    badge.querySelector(".net-text").textContent = online ? "Connected" : `Offline (${offlineBuffer.length})`;
    byId("teleBuffer").textContent = `${offlineBuffer.length} pts`;
  }

  function flushOfflineBuffer() {
    if (!session || !socket || !socket.connected || offlineBuffer.length === 0) return;
    socket.emit("trail_batch", { roomCode: session.room, points: offlineBuffer });
    offlineBuffer = [];
    localStorage.setItem(BUFFER_KEY, JSON.stringify(offlineBuffer));
    updateNetworkUI();
  }

  if (socket) {
    socket.on("connect", () => {
      updateNetworkUI();
      if (session) {
        socket.emit("join_room", { roomCode: session.room, userId: session.userId, name: session.name });
        if (latestOwnPoint) socket.emit("location_update", latestOwnPoint);
        flushOfflineBuffer();
      }
    });

    socket.on("disconnect", updateNetworkUI);

    socket.on("room_snapshot", (list) => {
      if (!Array.isArray(list)) return;
      Object.keys(liveMembers).forEach((id) => {
        if (!session || id !== session.userId) delete liveMembers[id];
      });
      list.forEach((m) => {
        if (!m || !m.userId) return;
        liveMembers[m.userId] = m;
        if (Number.isFinite(m.lat) && Number.isFinite(m.lng)) {
          upsertMapPin(m);
          updateCoveredTrail(m.userId, m.lat, m.lng, session && m.userId === session.userId);
        }
      });
      refreshDmDropdown();
      renderFriendsList();
    });

    socket.on("member_joined", ({ userId, name }) => {
      showToast(`${name} joined the room`);
      if (userId && !liveMembers[userId]) {
        liveMembers[userId] = { userId, name, online: true };
        refreshDmDropdown();
        renderFriendsList();
      }
      if (session && latestOwnPoint) socket.emit("location_update", latestOwnPoint);
      if (session && eodLogs.length > 0) socket.emit("trail_batch", { roomCode: session.room, points: eodLogs.slice(-150) });
    });

    socket.on("member_moved", (m) => {
      if (!m || !m.userId) return;
      const isFirstPin = !friendMarkers[m.userId];
      liveMembers[m.userId] = m;
      if (Number.isFinite(m.lat) && Number.isFinite(m.lng)) {
        upsertMapPin(m);
        updateCoveredTrail(m.userId, m.lat, m.lng, false);
        if (isFirstPin) showToast(`${m.name}'s live location is now on the map`);
      }
      refreshDmDropdown();
      renderFriendsList();
      if (followingUserId === m.userId) updateFollowRoute();

      if (Number.isFinite(m.lat) && Number.isFinite(m.lng)) {
        const { station, distanceMeters } = findNearestStation(m.lat, m.lng);
        const key = `${m.userId}_${station.code || station.name}`;
        if (distanceMeters <= 500 && !window[key]) {
          window[key] = true;
          triggerArrivalAlert(m.name, station);
        }
      }
    });

    socket.on("trail_batch", (points) => {
      if (!Array.isArray(points)) return;
      points.forEach((pt) => {
        if (pt && pt.userId && Number.isFinite(pt.lat) && Number.isFinite(pt.lng)) {
          updateCoveredTrail(pt.userId, pt.lat, pt.lng, session && pt.userId === session.userId);
        }
      });
    });

    socket.on("chat_history", (rows) => {
      if (!Array.isArray(rows)) return;
      const byIdMap = new Map(chatHistory.map((m) => [m.id, m]));
      rows.forEach((r) => byIdMap.set(r.id, r));
      chatHistory = pruneOldChats(Array.from(byIdMap.values())).sort((a, b) => a.ts - b.ts).slice(-300);
      localStorage.setItem(CHAT_KEY, JSON.stringify(chatHistory));
      renderChatMessages();
    });

    socket.on("chat_message", (msg) => {
      if (!msg || !msg.text) return;
      if (!chatHistory.some((m) => m.id === msg.id)) {
        chatHistory.push(msg);
        chatHistory = pruneOldChats(chatHistory).slice(-300);
        localStorage.setItem(CHAT_KEY, JSON.stringify(chatHistory));
      }
      const isMe = session && msg.fromId === session.userId;
      const chatOpen = byId("tab-chat").classList.contains("active");
      if (!isMe && !chatOpen) {
        unreadChatCount += 1;
        updateUnreadBadges();
        showToast(msg.type === "dm" ? `Private DM from ${msg.fromName}: ${msg.text}` : `${msg.fromName}: ${msg.text}`);
      }
      renderChatMessages();
    });

    socket.on("member_left", ({ userId }) => {
      if (friendMarkers[userId]) { map.removeLayer(friendMarkers[userId]); delete friendMarkers[userId]; }
      if (followingUserId === userId) stopFollowing();
      delete liveMembers[userId];
      refreshDmDropdown();
      renderFriendsList();
    });
  }

  // =========================================================================
  // 6. INSTANT NON-BLOCKING GPS HANDLER
  // =========================================================================
  function handleNewCoordinates(lat, lng, speedMs) {
    if (!session || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
    const speedKmh = speedMs && speedMs > 0 ? Math.round(speedMs * 3.6) : 0;
    const { station: nearest, distanceMeters: minDist } = findNearestStation(lat, lng);
    const displayPlace = currentPlaceName || `${lat.toFixed(4)}, ${lng.toFixed(4)}`;

    byId("teleSpeed").textContent = `${speedKmh} km/h`;
    byId("teleStation").textContent = `${nearest.code || nearest.name} (${(minDist / 1000).toFixed(1)} km)`;
    byId("teleLocation").textContent = `Location: ${displayPlace}`;

    const stKey = nearest.code || nearest.name;
    if (minDist <= 500 && lastAnnouncedStation !== stKey) {
      lastAnnouncedStation = stKey;
      triggerArrivalAlert(session.name, nearest);
    }

    const prev = eodLogs[eodLogs.length - 1];
    const moved = prev ? haversineMeters(prev.lat, prev.lng, lat, lng) : 999;

    const pt = {
      room: session.room,
      userId: session.userId,
      name: session.name,
      vehicle: session.vehicle || "",
      lat, lng, speedKmh,
      placeName: displayPlace,
      railLine: currentRailLine || "",
      nearestStation: nearest.code ? `${nearest.name} (${nearest.code})` : nearest.name,
      timestamp: Date.now()
    };

    latestOwnPoint = pt;
    liveMembers[session.userId] = pt;

    if (!prev || moved >= 12) {
      eodLogs.push(pt);
      if (eodLogs.length > 2000) eodLogs = eodLogs.slice(-2000);
      localStorage.setItem(LOGS_KEY, JSON.stringify(eodLogs));
      updateCoveredTrail(session.userId, lat, lng, true);
      renderTimeline();
    }

    byId("teleDist").textContent = `${(calcPathMeters(eodLogs) / 1000).toFixed(2)} km`;
    renderFriendsList();
    upsertMapPin(pt);

    if (!hasCenteredSelf) {
      hasCenteredSelf = true;
      map.setView([lat, lng], 15);
    }
    if (followingUserId) updateFollowRoute();

    // Immediately broadcast to room (never blocked by geocoding)
    if (socket && socket.connected && navigator.onLine) {
      socket.emit("location_update", pt);
      if (offlineBuffer.length > 0) flushOfflineBuffer();
    } else if (!prev || moved >= 12) {
      offlineBuffer.push(pt);
      localStorage.setItem(BUFFER_KEY, JSON.stringify(offlineBuffer));
      updateNetworkUI();
    }

    // Run place name & railway track lookups in the background
    refreshPlaceNameInBackground(lat, lng);
    fetchNearbyRailsAndStations(lat, lng);
  }

  function upsertMapPin(member) {
    const isSelf = session && member.userId === session.userId;
    const html = `<div class="vehicle-pin ${isSelf ? "self-pin" : ""}"><span>${escapeHtml(isSelf ? "Me" : member.name)}</span><span class="pin-tag">${member.speedKmh || 0} km/h</span></div>`;
    const icon = L.divIcon({ className: "", html, iconSize: [140, 32], iconAnchor: [70, 16] });
    const locLine = member.placeName ? `<br/>Location: ${escapeHtml(member.placeName)}` : "";
    const railLine = member.railLine ? `<br/>Rail: ${escapeHtml(member.railLine)}` : "";
    const popupHtml = `<strong>${escapeHtml(member.name)}${isSelf ? " (You)" : ""}</strong>${locLine}${railLine}<br/>Near: ${escapeHtml(member.nearestStation || "Locating...")}`;

    if (friendMarkers[member.userId]) {
      friendMarkers[member.userId].setLatLng([member.lat, member.lng]);
      friendMarkers[member.userId].setIcon(icon);
      friendMarkers[member.userId].setPopupContent(popupHtml);
    } else {
      friendMarkers[member.userId] = L.marker([member.lat, member.lng], { icon }).addTo(map).bindPopup(popupHtml);
    }
  }

  function renderFriendsList() {
    const listEl = byId("friendsList");
    const members = Object.values(liveMembers);
    byId("navFriendCount").textContent = members.length;

    if (members.length === 0) {
      listEl.innerHTML = `<div class="empty-msg">Waiting for companions to join room ${escapeHtml(session?.room || "")}.</div>`;
      return;
    }

    listEl.innerHTML = "";
    members.forEach((member) => {
      const isSelf = session && member.userId === session.userId;
      const isFollowing = followingUserId === member.userId;
      const hasCoords = Number.isFinite(member.lat) && Number.isFinite(member.lng);
      const card = document.createElement("div");
      card.className = "list-card friend-card";
      card.innerHTML = `
        <div class="friend-top">
          <div>
            <strong>${escapeHtml(member.name)} ${isSelf ? "(You)" : ""}</strong>
            <div class="meta-line">${hasCoords ? `${escapeHtml(member.placeName || member.nearestStation || "Live")} &bull; ${member.speedKmh || 0} km/h` : "Waiting for GPS permission..."}</div>
            ${member.railLine ? `<div class="meta-line" style="color:#FCD34D">Rail: ${escapeHtml(member.railLine)}</div>` : ""}
          </div>
        </div>
        ${isSelf ? "" : `
          <div class="friend-actions">
            <button class="btn btn-xs ${isFollowing ? "btn-danger-outline" : "btn-blue"} flex-1 btn-follow-user" type="button" ${hasCoords ? "" : "disabled"}>
              ${isFollowing ? "Stop Follow" : "Follow Shortest Path"}
            </button>
            <button class="btn btn-xs btn-subtle btn-dm-user" type="button">Personal DM</button>
          </div>`}
      `;
      card.querySelector(".friend-top").onclick = () => {
        if (hasCoords) map.setView([member.lat, member.lng], 16);
      };
      if (!isSelf) {
        card.querySelector(".btn-follow-user").onclick = () => isFollowing ? stopFollowing() : startFollowing(member.userId);
        card.querySelector(".btn-dm-user").onclick = () => openPersonalDm(member.userId);
      }
      listEl.appendChild(card);
    });
  }

  function switchTab(target) {
    document.querySelectorAll("[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === target));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${target}`));
    if (target === "chat") { unreadChatCount = 0; updateUnreadBadges(); renderChatMessages(); }
  }
  document.querySelectorAll("[data-tab]").forEach((btn) => { btn.onclick = () => switchTab(btn.dataset.tab); });

  function copyInviteLink() {
    if (!session) return;
    const url = `${window.location.origin}/?room=${encodeURIComponent(session.room)}`;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(() => showToast(`Invite link copied for ${session.room}`)).catch(() => prompt("Copy invite link:", url));
    } else {
      prompt("Copy invite link:", url);
    }
  }

  function startTrackingSession() {
    if (!session) return;
    hasCenteredSelf = false;
    byId("setupCard").classList.add("hidden");
    byId("activeCard").classList.remove("hidden");
    byId("btnHeaderInvite").classList.remove("hidden");
    byId("activeRoomCode").textContent = session.room;

    // Show self immediately in Companions list
    liveMembers[session.userId] = { userId: session.userId, name: session.name, online: true };
    renderFriendsList();

    eodLogs.forEach((pt) => updateCoveredTrail(session.userId, pt.lat, pt.lng, true));
    byId("teleDist").textContent = `${(calcPathMeters(eodLogs) / 1000).toFixed(2)} km`;

    if ("wakeLock" in navigator) navigator.wakeLock.request("screen").then((w) => { wakeLock = w; }).catch(() => {});
    if (socket && socket.connected) {
      socket.emit("join_room", { roomCode: session.room, userId: session.userId, name: session.name });
    }
    renderChatMessages();

    if (!("geolocation" in navigator)) {
      byId("teleLocation").textContent = "Location: GPS not supported on this browser";
      return;
    }

    const onGpsError = (err) => {
      byId("teleLocation").textContent = `GPS Error: ${err.message} (Allow Location in browser settings)`;
      showToast(`GPS blocked: ${err.message}`);
    };

    navigator.geolocation.getCurrentPosition(
      (pos) => handleNewCoordinates(pos.coords.latitude, pos.coords.longitude, pos.coords.speed),
      onGpsError,
      { enableHighAccuracy: false, maximumAge: 30000, timeout: 10000 }
    );

    if (watchId === null) {
      watchId = navigator.geolocation.watchPosition(
        (pos) => handleNewCoordinates(pos.coords.latitude, pos.coords.longitude, pos.coords.speed),
        onGpsError,
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 }
      );
    }
  }

  byId("btnGenRoom").onclick = () => {
    byId("inputRoom").value = "SAFE-" + Math.floor(100 + Math.random() * 900);
  };

  byId("btnConnect").onclick = () => {
    const name = byId("inputName").value.trim() || "Traveler";
    const room = byId("inputRoom").value.trim().toUpperCase() || ("SAFE-" + Math.floor(100 + Math.random() * 900));
    const vehicle = byId("inputVehicle").value.trim();
    session = { userId: "u_" + Math.random().toString(36).slice(2, 9), name, room, vehicle, connectedAt: Date.now() };
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session));
    startTrackingSession();
  };

  byId("btnDisconnect").onclick = () => {
    if (!confirm("End live location sharing and disconnect?")) return;
    stopFollowing();
    if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
    if (wakeLock) wakeLock.release().catch(() => {});
    if (session && socket) socket.emit("leave_room", { roomCode: session.room, userId: session.userId });
    sessionStorage.removeItem(STORAGE_KEY);
    session = null;
    byId("activeCard").classList.add("hidden");
    byId("btnHeaderInvite").classList.add("hidden");
    byId("setupCard").classList.remove("hidden");
    showToast("Disconnected");
  };

  byId("btnCopyRoom").onclick = copyInviteLink;
  byId("btnHeaderInvite").onclick = copyInviteLink;
  byId("btnCenterMe").onclick = () => {
    if (session && friendMarkers[session.userId]) map.setView(friendMarkers[session.userId].getLatLng(), 16);
  };

  function renderTimeline() {
    const list = byId("timelineList");
    const scrubber = byId("dayScrubber");
    if (eodLogs.length === 0) return;
    scrubber.max = String(eodLogs.length - 1);
    scrubber.value = String(eodLogs.length - 1);
    list.innerHTML = "";
    [...eodLogs].reverse().slice(0, 40).forEach((pt) => {
      const div = document.createElement("div");
      div.className = "list-card";
      div.innerHTML = `
        <div class="section-row" style="margin-bottom:2px">
          <strong>${pt.speedKmh} km/h</strong>
          <span class="mono hint">${new Date(pt.timestamp).toLocaleTimeString()}</span>
        </div>
        <div class="meta-line">${escapeHtml(pt.placeName || pt.nearestStation)}${pt.railLine ? ` &bull; ${escapeHtml(pt.railLine)}` : ""}</div>
      `;
      list.appendChild(div);
    });
  }

  byId("dayScrubber").addEventListener("input", (e) => {
    const pt = eodLogs[Number(e.target.value)];
    if (!pt) return;
    byId("scrubberTime").textContent = new Date(pt.timestamp).toLocaleTimeString();
    if (scrubberMarker) map.removeLayer(scrubberMarker);
    scrubberMarker = L.circleMarker([pt.lat, pt.lng], { radius: 7, color: "#14B8A6", fillColor: "#0B111E", fillOpacity: 1 }).addTo(map);
    map.setView([pt.lat, pt.lng], 15);
  });

  byId("btnExportJson").onclick = () => {
    const blob = new Blob([JSON.stringify(eodLogs, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `near-dear-timeline-${todayStr()}.json`;
    a.click();
  };

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && session && "geolocation" in navigator) {
      navigator.geolocation.getCurrentPosition(
        (pos) => handleNewCoordinates(pos.coords.latitude, pos.coords.longitude, pos.coords.speed),
        () => {}, { enableHighAccuracy: true, maximumAge: 5000, timeout: 10000 }
      );
      flushOfflineBuffer();
    }
  });

  window.addEventListener("online", () => { updateNetworkUI(); flushOfflineBuffer(); });
  window.addEventListener("offline", updateNetworkUI);

  const urlRoom = new URLSearchParams(window.location.search).get("room");
  const pathMatch = window.location.pathname.match(/\/t\/([^/]+)/i);
  const invitedRoom = (urlRoom || (pathMatch ? decodeURIComponent(pathMatch[1]) : "")).trim().toUpperCase();

  if (invitedRoom) {
    if (session && session.room !== invitedRoom) {
      sessionStorage.removeItem(STORAGE_KEY);
      session = null;
    }
    byId("inputRoom").value = invitedRoom;
  }

  updateNetworkUI();
  renderVisibleStationGeofences();
  loadAllIndiaStations();
  renderTimeline();
  if (session) startTrackingSession();
});
