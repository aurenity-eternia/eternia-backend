const { Server } = require("socket.io");
const { supabaseAdmin } = require("./config/supabase");

const TRIGGER_WORDS = ["suicide", "self-harm", "end my life", "kill myself"];
const FREE_PEER_MESSAGE_LIMIT = 5;

function initSocket(httpServer) {
  const io = new Server(httpServer, {
    cors: { origin: "*", methods: ["GET", "POST"] },
  });

  io.on("connection", (socket) => {
    socket.on("join-room", async ({ roomId, userId, username, anonymous, role }) => {
      if (!roomId) return;
      const room = String(roomId);
      await socket.join(room);

      const socketsInRoom = await io.in(room).fetchSockets();
      console.log(`[Socket] ${username || socket.id} (${role || "peer"}) joined room ${room} (${socketsInRoom.length} in room)`);

      if (socketsInRoom.length >= 2) {
        // Tell the existing peer(s) in the room to create and send the WebRTC offer
        socket.to(room).emit("peer-joined", {
          socketId: socket.id,
          userId,
          displayName: anonymous ? "Anonymous Student" : username,
        });
      }
    });

    // WebRTC Signaling (Expert Video & BlackBox Voice)
    socket.on("webrtc-offer", ({ roomId, offer }) => {
      const room = String(roomId);
      console.log(`[WebRTC] Relaying offer in room ${room}`);
      socket.to(room).emit("webrtc-offer", { offer, from: socket.id });
    });

    socket.on("webrtc-answer", ({ roomId, answer }) => {
      const room = String(roomId);
      console.log(`[WebRTC] Relaying answer in room ${room}`);
      socket.to(room).emit("webrtc-answer", { answer, from: socket.id });
    });

    socket.on("webrtc-ice-candidate", ({ roomId, candidate }) => {
      const room = String(roomId);
      socket.to(room).emit("webrtc-ice-candidate", { candidate, from: socket.id });
    });

    // Peer Connect Real-Time Chat (First 5 messages FREE, then 5 Eternian for 30 mins)
    socket.on("send-chat", async ({ sessionId, senderId, senderName, content }) => {
      if (!content || !content.trim()) return;

      const { data: session } = await supabaseAdmin
        .from("sessions")
        .select("id, student_id, free_messages_used, is_paid_unlocked, paid_until")
        .eq("id", sessionId)
        .single();

      if (!session) return;

      if (session.student_id === senderId) {
        const now = new Date();
        const isPaidActive =
          session.is_paid_unlocked && session.paid_until && new Date(session.paid_until) > now;

        if (!isPaidActive) {
          if (session.free_messages_used >= FREE_PEER_MESSAGE_LIMIT) {
            socket.emit("chat-paywall", {
              message: "Your 5 free messages are used. Pay 5 Eternian Money to unlock 30 minutes of chat.",
              cost: 5,
            });
            return;
          }

          await supabaseAdmin
            .from("sessions")
            .update({ free_messages_used: session.free_messages_used + 1 })
            .eq("id", sessionId);
        }
      }

      const lower = content.toLowerCase();
      const hasTrigger = TRIGGER_WORDS.some((w) => lower.includes(w));

      const { data: saved } = await supabaseAdmin
        .from("chat_messages")
        .insert({
          session_id: sessionId,
          sender_id: senderId,
          content: content.trim(),
          is_flagged: hasTrigger,
        })
        .select("*")
        .single();

      if (hasTrigger) {
        await supabaseAdmin.from("escalations").insert({
          category: "TRIGGER_SNIPPET",
          summary: `Trigger Snippet: "${content.slice(0, 60)}"`,
          context_details: content,
          student_id: senderId,
          status: "OPEN",
        });
      }

      io.to(String(sessionId)).emit("receive-chat", {
        id: saved?.id || Date.now(),
        session_id: sessionId,
        sender_id: senderId,
        sender_name: senderName,
        content: content.trim(),
        created_at: saved?.created_at || new Date().toISOString(),
        free_messages_used:
          session.student_id === senderId && !session.is_paid_unlocked
            ? session.free_messages_used + 1
            : session.free_messages_used,
      });
    });

    socket.on("leave-room", ({ roomId }) => {
      const room = String(roomId);
      socket.leave(room);
      socket.to(room).emit("peer-left", { socketId: socket.id });
    });
  });

  return io;
}

module.exports = { initSocket };