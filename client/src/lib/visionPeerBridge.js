import Peer from 'peerjs';

/**
 * Shared PeerJS WebRTC bridge for phone-to-desktop camera streaming.
 * Enables zero-config streaming across Vercel, Cloud Tunnels, Campus Wi-Fi (even with AP isolation), and 4G/5G.
 */

const PEER_PREFIX = 'aurasync-dsatm-pair-';

const PEER_CONFIG = {
  debug: 0,
  config: {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' }
    ]
  }
};

export function getHostPeerId(codeOrToken) {
  const clean = String(codeOrToken || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return `${PEER_PREFIX}${clean}`;
}

/**
 * Desktop Host Listener: opens a PeerJS host on `aurasync-dsatm-pair-<shortCode>`
 * and listens for incoming DataConnections (telemetry + preview) and MediaCalls (live video).
 */
export function createVisionHostPeer({
  shortCode,
  onConnected,
  onData,
  onStream,
  onDisconnected,
  onReady,
  onError
}) {
  if (!shortCode) return () => {};

  const hostId = getHostPeerId(shortCode);
  let peer = null;
  let activeConn = null;
  let activeCall = null;
  let destroyed = false;

  try {
    peer = new Peer(hostId, PEER_CONFIG);
  } catch (err) {
    onError?.(err);
    return () => {};
  }

  peer.on('open', (id) => {
    if (destroyed) return;
    onReady?.(id);
  });

  peer.on('connection', (conn) => {
    if (destroyed) return;
    activeConn = conn;

    conn.on('open', () => {
      if (destroyed) return;
      onConnected?.({
        via: 'webrtc-peerjs',
        peerId: conn.peer,
        userAgent: conn.metadata?.userAgent || 'Smartphone Paired (WebRTC)'
      });
    });

    conn.on('data', (payload) => {
      if (destroyed || !payload) return;
      if (payload.type === 'camera:phone_connected') {
        onConnected?.(payload);
      } else if (payload.type === 'camera:phone_update') {
        onData?.(payload);
      } else if (payload.type === 'camera:phone_disconnected') {
        onDisconnected?.();
      }
    });

    conn.on('close', () => {
      if (!destroyed) onDisconnected?.();
    });

    conn.on('error', () => {
      // Keep listening for reconnect
    });
  });

  peer.on('call', (call) => {
    if (destroyed) return;
    activeCall = call;
    call.answer();
    call.on('stream', (remoteStream) => {
      if (!destroyed) {
        onStream?.(remoteStream);
      }
    });
    call.on('close', () => {
      if (!destroyed) onStream?.(null);
    });
  });

  peer.on('error', (err) => {
    if (destroyed) return;
    if (err?.type === 'unavailable-id') {
      // ID might linger briefly on signaling server after quick reload; handled gracefully
      console.warn('PeerJS host ID busy:', hostId);
    } else {
      onError?.(err);
    }
  });

  return () => {
    destroyed = true;
    try { activeConn?.close(); } catch {}
    try { activeCall?.close(); } catch {}
    try { peer?.destroy(); } catch {}
  };
}

/**
 * Mobile Client Sender: connects to desktop host `aurasync-dsatm-pair-<shortCode>`
 * and exposes `send(payload)` + `sendStream(mediaStream)`.
 */
export function createVisionClientPeer({
  targetCode,
  userAgent,
  onStatusChange,
  onError
}) {
  if (!targetCode) {
    return {
      send: () => {},
      sendStream: () => {},
      close: () => {}
    };
  }

  const hostPeerId = getHostPeerId(targetCode);
  let peer = null;
  let conn = null;
  let mediaCall = null;
  let destroyed = false;
  let retryTimer = null;

  const connectToHost = () => {
    if (destroyed || !peer || peer.destroyed || !peer.open) return;
    if (conn && conn.open) return;

    try {
      const nextConn = peer.connect(hostPeerId, {
        reliable: false,
        metadata: { userAgent }
      });
      conn = nextConn;

      nextConn.on('open', () => {
        if (destroyed) return;
        onStatusChange?.('connected');
        nextConn.send({
          type: 'camera:phone_connected',
          userAgent,
          connectedAt: new Date().toISOString()
        });
      });

      nextConn.on('close', () => {
        if (destroyed) return;
        onStatusChange?.('reconnecting');
      });

      nextConn.on('error', () => {
        if (destroyed) return;
        onStatusChange?.('reconnecting');
      });
    } catch (err) {
      onError?.(err);
    }
  };

  try {
    peer = new Peer(PEER_CONFIG);
  } catch (err) {
    onError?.(err);
    return {
      send: () => {},
      sendStream: () => {},
      close: () => {}
    };
  }

  peer.on('open', () => {
    if (destroyed) return;
    connectToHost();
    retryTimer = setInterval(() => {
      if (!conn || !conn.open) {
        connectToHost();
      }
    }, 2500);
  });

  peer.on('error', (err) => {
    if (destroyed) return;
    if (err?.type === 'peer-unavailable') {
      onStatusChange?.('waiting_desktop');
    } else {
      onError?.(err);
    }
  });

  return {
    isConnected: () => Boolean(conn && conn.open),
    send: (payload) => {
      if (conn && conn.open) {
        try {
          conn.send(payload);
          return true;
        } catch {
          return false;
        }
      }
      return false;
    },
    sendStream: (stream) => {
      if (!stream || !peer || !peer.open || destroyed) return;
      try {
        if (mediaCall) mediaCall.close();
        mediaCall = peer.call(hostPeerId, stream);
      } catch (err) {
        console.warn('WebRTC media call skipped:', err);
      }
    },
    close: () => {
      destroyed = true;
      if (retryTimer) clearInterval(retryTimer);
      try { mediaCall?.close(); } catch {}
      try { conn?.close(); } catch {}
      try { peer?.destroy(); } catch {}
    }
  };
}
