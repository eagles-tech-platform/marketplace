import { io, type Socket } from "socket.io-client";
import { API_BASE_URL } from "@/lib/api";

/**
 * The backend serves Socket.IO on the same origin/port as the REST API.
 * Remove the trailing "/api" suffix to get the server base URL.
 *
 * Authentication is handled through the HttpOnly session cookie.
 * The browser sends the cookie automatically because withCredentials
 * is enabled.
 */
const SOCKET_URL = API_BASE_URL.replace(/\/api\/?$/, "").replace(/\/$/, "");

let socket: Socket | null = null;

/**
 * Returns a shared authenticated Marketplace chat socket.
 *
 * The HttpOnly session cookie is used for authentication.
 * No access token is exposed to JavaScript.
 */
export function getSocket(): Socket {
  if (!SOCKET_URL) {
    throw new Error("Socket.IO server URL is not configured.");
  }

  if (!socket) {
    const s = io(SOCKET_URL, {
      withCredentials: true,
      autoConnect: true,

      // Automatic reconnection.
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 800,
      reconnectionDelayMax: 5000,

      // Connection timeout.
      timeout: 20000,

      // Prefer WebSocket, fall back to HTTP long-polling.
      transports: ["websocket", "polling"],
    });

    socket = s;

    /**
     * Handle authentication failures.
     * Do not keep retrying with an invalid session.
     */
    s.on("connect_error", (error) => {
      const message = error.message?.toLowerCase() || "";

      if (
        message.includes("not authenticated") ||
        message.includes("session invalid") ||
        message.includes("session_invalid")
      ) {
        s.disconnect();
      }
    });
  }

  return socket;
}

/**
 * Disconnects the shared socket and releases its listeners.
 *
 * Call this when the user logs out or the chat connection
 * is no longer required.
 */
export function disconnectSocket(): void {
  if (!socket) return;

  socket.removeAllListeners();
  socket.disconnect();
  socket = null;
}
