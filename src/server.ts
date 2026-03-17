import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import { createServer } from "http";
import Anthropic from "@anthropic-ai/sdk";
import QRCode from "qrcode";
import { networkInterfaces } from "os";
import path from "path";

const PORT = process.env.PORT ? parseInt(process.env.PORT) : 3000;

function getLocalIP(): string {
  const nets = networkInterfaces();
  for (const name of Object.keys(nets)) {
    const iface = nets[name];
    if (!iface) continue;
    for (const net of iface) {
      if (net.family === "IPv4" && !net.internal) {
        return net.address;
      }
    }
  }
  return "localhost";
}

const app = express();
app.use(express.static(path.join(__dirname, "../public")));

const server = createServer(app);
const wss = new WebSocketServer({ server });

const anthropic = new Anthropic();

type ConversationMessage = {
  role: "user" | "assistant";
  content: string;
};

wss.on("connection", (ws: WebSocket) => {
  const clientIP =
    (ws as unknown as { _socket?: { remoteAddress?: string } })._socket
      ?.remoteAddress ?? "unknown";
  console.log(`[+] Phone connected from ${clientIP}`);

  const history: ConversationMessage[] = [];

  ws.on("message", async (raw: Buffer) => {
    let msg: { type: string; content?: string };
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === "message" && typeof msg.content === "string") {
      const userText = msg.content.trim();
      if (!userText) return;

      history.push({ role: "user", content: userText });

      // Notify client that streaming is starting
      ws.send(JSON.stringify({ type: "start" }));

      try {
        let fullText = "";

        const stream = anthropic.messages.stream({
          model: "claude-opus-4-6",
          max_tokens: 4096,
          messages: history,
        });

        for await (const event of stream) {
          if (ws.readyState !== WebSocket.OPEN) break;
          if (
            event.type === "content_block_delta" &&
            event.delta.type === "text_delta"
          ) {
            const chunk = event.delta.text;
            fullText += chunk;
            ws.send(JSON.stringify({ type: "chunk", content: chunk }));
          }
        }

        history.push({ role: "assistant", content: fullText });

        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "done" }));
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown error";
        console.error("Claude API error:", message);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "error", content: message }));
        }
        // Remove the user message from history since we failed
        history.pop();
      }
    } else if (msg.type === "clear") {
      history.length = 0;
      ws.send(JSON.stringify({ type: "cleared" }));
      console.log(`[~] Conversation cleared for ${clientIP}`);
    }
  });

  ws.on("close", () => {
    console.log(`[-] Phone disconnected from ${clientIP}`);
  });

  ws.on("error", (err) => {
    console.error(`[!] WebSocket error from ${clientIP}:`, err.message);
  });
});

server.listen(PORT, "0.0.0.0", async () => {
  const localIP = getLocalIP();
  const url = `http://${localIP}:${PORT}`;

  console.log("\n╔════════════════════════════════╗");
  console.log("║       ClaudeConnect Ready      ║");
  console.log("╚════════════════════════════════╝\n");
  console.log(`📡 PC server:    http://localhost:${PORT}`);
  console.log(`📱 Phone URL:    ${url}\n`);
  console.log("📷 Scan QR code from your phone:\n");

  try {
    const qr = await QRCode.toString(url, { type: "terminal", small: true });
    console.log(qr);
  } catch {
    console.log("   (install qrcode package for QR support)");
  }

  console.log("⚡ Waiting for phone connections...\n");
  console.log(
    "   Make sure your phone is on the same Wi-Fi network as this PC.\n"
  );
});
