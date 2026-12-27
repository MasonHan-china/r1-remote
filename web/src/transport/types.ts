export type AppMode = 'web-bluetooth' | 'bridge' | 'unsupported';
export type ConnectionState = 'disconnected' | 'connecting' | 'connected';

export interface TransportWriteOptions {
  reliable?: boolean;
  emergency?: boolean;
}

export interface ConnectOptions {
  acceptAllDevices?: boolean;
}

export interface R1Transport {
  readonly mode: 'web-bluetooth' | 'bridge';
  readonly isConnected: boolean;
  readonly deviceName: string | null;
  canEmergencyStop(): boolean;
  connect(options?: ConnectOptions): Promise<void>;
  disconnect(): Promise<void>;
  sendPayload(payload: Uint8Array, options?: TransportWriteOptions): Promise<void>;
  sendEmergencyStop(): Promise<void>;
  onNotify(cb: (hex: string) => void): () => void;
  onDisconnect(cb: (reason?: string) => void): () => void;
  onStatusChange?(cb: (connected: boolean, deviceName: string | null, message?: string) => void): () => void;
  onEmergencyStop(cb: (source: string, isSelf: boolean) => void): () => void;
}
