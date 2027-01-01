export type TransportMode = 'capacitor-ble' | 'web-bluetooth' | 'bridge';
export type AppMode = TransportMode | 'unsupported';
export type ConnectionState = 'disconnected' | 'connecting' | 'connected';

export interface TransportWriteOptions {
  reliable?: boolean;
  emergency?: boolean;
  signal?: AbortSignal;
  onFragmentSent?: () => void;
}

export interface ConnectOptions {
  acceptAllDevices?: boolean;
  forcePicker?: boolean;
  silentAuto?: boolean;
}

export interface RememberedBleDevice {
  deviceId: string;
  name: string;
}

export interface R1Transport {
  readonly mode: TransportMode;
  readonly isConnected: boolean;
  readonly deviceName: string | null;
  readonly negotiatedMtu?: number | null;
  canEmergencyStop(): boolean;
  connect(options?: ConnectOptions): Promise<void>;
  disconnect(): Promise<void>;
  cancelPendingConnect?(): void;
  getRememberedDevice?(): RememberedBleDevice | null;
  clearRememberedDevice?(): void;
  sendPayload(payload: Uint8Array, options?: TransportWriteOptions): Promise<void>;
  sendEmergencyStop(): Promise<void>;
  onNotify(cb: (hex: string) => void): () => void;
  onDisconnect(cb: (reason?: string) => void): () => void;
  onStatusChange?(
    cb: (connected: boolean, deviceName: string | null, message?: string) => void
  ): () => void;
  onEmergencyStop(cb: (source: string, isSelf: boolean) => void): () => void;
}
