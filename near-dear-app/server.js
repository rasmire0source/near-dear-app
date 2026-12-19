const express = require("express");
const http = require("http");
const path = require("path");
const { Server } = require("socket.io");
const sqlite3 = require("sqlite3").verbose();

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] },
  transports: ["websocket", "polling"]
});

const PORT = process.env.PORT || 3000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

app.use(express.static(path.join(__dirname, "public")));
app.get("/t/:room", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

const db = new sqlite3.Database(path.join(__dirname, "neardear.db"));

db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY,
      room_code TEXT NOT NULL,
      type TEXT NOT NULL,
      from_id TEXT NOT NULL,
      from_name TEXT NOT NULL,
      to_id TEXT,
      to_name TEXT,
      text TEXT NOT NULL,
      ts INTEGER NOT NULL
    )
  `);
});

function purgeExpiredChats() {
  const cutoff = Date.now() - SEVEN_DAYS_MS;
  db.run(`DELETE FROM chats WHERE ts < ?`, [cutoff], (err) => {
    if (err) console.error("Chat cleanup error:", err.message);
  });
}

purgeExpiredChats();
setInterval(purgeExpiredChats, 6 * 60 * 60 * 1000);

const rooms = new Map();
const socketMeta = new Map();

function getRoomMap(roomCode) {
  if (!rooms.has(roomCode)) rooms.set(roomCode, new Map());
  return rooms.get(roomCode);
}

io.on("connection", (socket) => {
  socket.on("join_room", ({ roomCode, userId, name }) => {
    if (!roomCode || !userId) return;
    const room = roomCode.trim().toUpperCase();
    socket.join(room);
    socketMeta.set(socket.id, { roomCode: room, userId, name: name || "Traveler" });

    const roomMap = getRoomMap(room);
    const existing = roomMap.get(userId) || {};
    roomMap.set(userId, {
      ...existing,
      room,
      userId,
      name: name || existing.name || "Traveler",
      socketId: socket.id,
      online: true
    });

    // Broadcast full member list to EVERYONE in the room
    io.to(room).emit("room_snapshot", Array.from(roomMap.values()));

    // Send last 7 days of chat history
    const cutoff = Date.now() - SEVEN_DAYS_MS;
    db.all(
      `SELECT id, room_code AS room, type, from_id AS fromId, from_name AS fromName,
              to_id AS toId, to_name AS toName, text, ts
       FROM chats
       WHERE room_code = ? AND ts >= ?
         AND (type = 'room' OR from_id = ? OR to_id = ?)
       ORDER BY ts ASC`,
      [room, cutoff, userId, userId],
      (err, rows) => {
        if (!err) socket.emit("chat_history", rows || []);
      }
    );

    socket.to(room).emit("member_joined", { userId, name: name || "Traveler" });
  });

  socket.on("location_update", (pt) => {
    if (!pt || !pt.room || !pt.userId) return;
    const room = pt.room.trim().toUpperCase();
    const roomMap = getRoomMap(room);
    const updated = { ...pt, room, socketId: socket.id, online: true };
    roomMap.set(pt.userId, updated);
    socket.to(room).emit("member_moved", updated);
  });

  socket.on("trail_batch", ({ roomCode, points }) => {
    if (!roomCode || !Array.isArray(points) || points.length === 0) return;
    socket.to(roomCode.trim().toUpperCase()).emit("trail_batch", points);
  });

  socket.on("chat_message", (msg) => {
    if (!msg || !msg.room || !msg.text) return;
    const room = msg.room.trim().toUpperCase();
    const ts = msg.ts || Date.now();
    const record = { ...msg, room, ts };

    db.run(
      `INSERT OR IGNORE INTO chats (id, room_code, type, from_id, from_name, to_id, to_name, text, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [record.id, room, record.type, record.fromId, record.fromName, record.toId || null, record.toName || null, record.text, ts]
    );

    if (record.type === "dm" && record.toId) {
      const roomMap = getRoomMap(room);
      const target = roomMap.get(record.toId);
      if (target && target.socketId) {
        io.to(target.socketId).emit("chat_message", record);
      }
      socket.emit("chat_message", record);
    } else {
      io.to(room).emit("chat_message", record);
    }
  });

  socket.on("leave_room", ({ roomCode, userId }) => {
    if (!roomCode || !userId) return;
    const room = roomCode.trim().toUpperCase();
    const roomMap = rooms.get(room);
    if (roomMap) {
      roomMap.delete(userId);
      if (roomMap.size === 0) rooms.delete(room);
      else io.to(room).emit("room_snapshot", Array.from(roomMap.values()));
    }
    socket.leave(room);
    socket.to(room).emit("member_left", { userId });
  });

  socket.on("disconnect", () => {
    const meta = socketMeta.get(socket.id);
    if (!meta) return;
    socketMeta.delete(socket.id);
    const roomMap = rooms.get(meta.roomCode);
    if (roomMap && roomMap.has(meta.userId)) {
      const m = roomMap.get(meta.userId);
      m.online = false;
      io.to(meta.roomCode).emit("room_snapshot", Array.from(roomMap.values()));
    }
  });
});

server.listen(PORT, () => {
  console.log(`Near Dear server running on http://localhost:${PORT}`);
});
