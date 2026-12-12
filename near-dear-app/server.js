const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const sqlite3 = require("sqlite3").verbose();
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] }
});

const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// =========================================================================
// SQLITE PERSISTENT STORAGE + AUTO 7-DAY CLEANUP
// =========================================================================
const db = new sqlite3.Database(path.join(__dirname, "neardear.db"), (err) => {
  if (err) {
    console.error("SQLite connection error:", err.message);
  }
});

function logDbErr(err) {
  if (err) console.error("SQLite query error:", err.message);
}

db.serialize(() => {
  db.run(
    `
    CREATE TABLE IF NOT EXISTS members (
      room_code TEXT NOT NULL,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      vehicle TEXT,
      mode TEXT DEFAULT 'auto',
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      speed_kmh INTEGER DEFAULT 0,
      battery INTEGER,
      steps INTEGER DEFAULT 0,
      address TEXT,
      nearest_station TEXT,
      next_station TEXT,
      eta_mins INTEGER,
      sos INTEGER DEFAULT 0,
      online INTEGER DEFAULT 1,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (room_code, user_id)
    )
  `,
    logDbErr
  );

  db.run(
    `
    CREATE TABLE IF NOT EXISTS route_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_code TEXT NOT NULL,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      mode TEXT,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      speed_kmh INTEGER DEFAULT 0,
      steps INTEGER DEFAULT 0,
      address TEXT,
      nearest_station TEXT,
      timestamp INTEGER NOT NULL
    )
  `,
    logDbErr
  );

  db.run(
    `CREATE INDEX IF NOT EXISTS idx_history_room_ts ON route_history(room_code, timestamp)`,
    logDbErr
  );
});

function pruneOldHistory() {
  const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  db.run(`DELETE FROM route_history WHERE timestamp < ?`, [sevenDaysAgo], logDbErr);
}
pruneOldHistory();
setInterval(pruneOldHistory, 6 * 60 * 60 * 1000);

function getRoomSnapshot(roomCode, callback) {
  db.all(
    `SELECT * FROM members WHERE room_code = ? ORDER BY updated_at DESC`,
    [roomCode],
    (err, members) => {
      if (err) return callback(err);
      const dayStart = new Date();
      dayStart.setHours(0, 0, 0, 0);
      db.all(
        `SELECT * FROM route_history WHERE room_code = ? AND timestamp >= ? ORDER BY timestamp ASC LIMIT 2000`,
        [roomCode, dayStart.getTime()],
        (err2, history) => {
          callback(err2, { members: members || [], history: history || [] });
        }
      );
    }
  );
}

app.get("/api/rooms/:roomCode/export", (req, res) => {
  const roomCode = req.params.roomCode.trim().toUpperCase();
  getRoomSnapshot(roomCode, (err, snapshot) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ roomCode, exportedAt: new Date().toISOString(), ...snapshot });
  });
});

// =========================================================================
// SOCKET.IO REAL-TIME SAFETY & LOCATION ENGINE
// =========================================================================
const socketSessionMap = new Map();

io.on("connection", (socket) => {
  socket.on("join_room", ({ roomCode, userId, name }) => {
    if (!roomCode) return;
    const cleanRoom = roomCode.trim().toUpperCase();
    socket.join(cleanRoom);

    if (userId) {
      socketSessionMap.set(socket.id, { roomCode: cleanRoom, userId, name });
      db.run(
        `UPDATE members SET online = 1, updated_at = ? WHERE room_code = ? AND user_id = ?`,
        [Date.now(), cleanRoom, userId],
        logDbErr
      );
    }

    getRoomSnapshot(cleanRoom, (err, snapshot) => {
      if (!err) socket.emit("room_snapshot", snapshot);
    });
  });

  socket.on("location_update", (pt) => {
    if (!pt || !pt.roomCode || !pt.userId) return;
    if (!Number.isFinite(pt.lat) || !Number.isFinite(pt.lng)) return;
    const cleanRoom = pt.roomCode.trim().toUpperCase();
    const now = pt.timestamp || Date.now();

    socketSessionMap.set(socket.id, { roomCode: cleanRoom, userId: pt.userId, name: pt.name });

    db.run(
      `INSERT INTO members (
        room_code, user_id, name, vehicle, mode, lat, lng, speed_kmh, battery, steps,
        address, nearest_station, next_station, eta_mins, sos, online, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(room_code, user_id) DO UPDATE SET
        name = excluded.name,
        vehicle = excluded.vehicle,
        mode = excluded.mode,
        lat = excluded.lat,
        lng = excluded.lng,
        speed_kmh = excluded.speed_kmh,
        battery = excluded.battery,
        steps = excluded.steps,
        address = excluded.address,
        nearest_station = excluded.nearest_station,
        next_station = excluded.next_station,
        eta_mins = excluded.eta_mins,
        sos = excluded.sos,
        online = 1,
        updated_at = excluded.updated_at`,
      [
        cleanRoom,
        pt.userId,
        pt.name || "Traveler",
        pt.vehicle || "",
        pt.mode || "auto",
        pt.lat,
        pt.lng,
        pt.speedKmh || 0,
        pt.battery ?? null,
        pt.steps || 0,
        pt.address || "",
        pt.nearestStation || "",
        pt.nextStation || "",
        pt.etaMins ?? null,
        pt.sos ? 1 : 0,
        now
      ],
      logDbErr
    );

    if (pt.logToHistory) {
      db.run(
        `INSERT INTO route_history (
          room_code, user_id, name, mode, lat, lng, speed_kmh, steps, address, nearest_station, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          cleanRoom,
          pt.userId,
          pt.name || "Traveler",
          pt.mode || "auto",
          pt.lat,
          pt.lng,
          pt.speedKmh || 0,
          pt.steps || 0,
          pt.address || "",
          pt.nearestStation || "",
          now
        ],
        logDbErr
      );
    }

    io.to(cleanRoom).emit("member_moved", {
      ...pt,
      roomCode: cleanRoom,
      online: 1,
      updatedAt: now
    });
  });

  socket.on("sos_trigger", ({ roomCode, userId, name, address, lat, lng }) => {
    if (!roomCode) return;
    const cleanRoom = roomCode.trim().toUpperCase();
    db.run(
      `UPDATE members SET sos = 1, updated_at = ? WHERE room_code = ? AND user_id = ?`,
      [Date.now(), cleanRoom, userId],
      logDbErr
    );
    io.to(cleanRoom).emit("sos_alert", {
      userId,
      name: name || "Companion",
      address: address || `${Number.isFinite(lat) ? lat.toFixed(4) : "0"}, ${Number.isFinite(lng) ? lng.toFixed(4) : "0"}`,
      lat,
      lng,
      timestamp: Date.now()
    });
  });

  socket.on("offline_batch", ({ roomCode, points }) => {
    if (!roomCode || !Array.isArray(points) || points.length === 0) return;
    const cleanRoom = roomCode.trim().toUpperCase();

    const stmt = db.prepare(
      `INSERT INTO route_history (
        room_code, user_id, name, mode, lat, lng, speed_kmh, steps, address, nearest_station, timestamp
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const pt of points) {
      if (!pt || !Number.isFinite(pt.lat) || !Number.isFinite(pt.lng)) continue;
      stmt.run([
        cleanRoom,
        pt.userId,
        pt.name || "Traveler",
        pt.mode || "auto",
        pt.lat,
        pt.lng,
        pt.speedKmh || 0,
        pt.steps || 0,
        pt.address || "",
        pt.nearestStation || "",
        pt.timestamp || Date.now()
      ]);
    }
    stmt.finalize((err) => {
      if (err) return logDbErr(err);
      io.to(cleanRoom).emit("history_synced", { count: points.length, points });
    });
  });

  socket.on("station_alert", (alert) => {
    if (!alert || !alert.roomCode) return;
    const cleanRoom = alert.roomCode.trim().toUpperCase();
    io.to(cleanRoom).emit("station_alert", alert);
  });

  socket.on("manual_disconnect", ({ roomCode, userId }) => {
    if (!roomCode || !userId) return;
    const cleanRoom = roomCode.trim().toUpperCase();
    db.run(`DELETE FROM members WHERE room_code = ? AND user_id = ?`, [cleanRoom, userId], logDbErr);
    io.to(cleanRoom).emit("member_left", { userId });
  });

  socket.on("disconnect", () => {
    const info = socketSessionMap.get(socket.id);
    if (info) {
      db.run(
        `UPDATE members SET online = 0, updated_at = ? WHERE room_code = ? AND user_id = ?`,
        [Date.now(), info.roomCode, info.userId],
        logDbErr
      );
      io.to(info.roomCode).emit("member_offline", { userId: info.userId, lastSeen: Date.now() });
      socketSessionMap.delete(socket.id);
    }
  });
});

app.get("/t/:roomCode", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

server.listen(PORT, () => {
  console.log(`Near Dear Safety server running on http://localhost:${PORT}`);
});