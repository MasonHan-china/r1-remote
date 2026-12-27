import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'io.github.r1remote.app',
  appName: '小帮R1遥控器',
  webDir: 'dist',
  android: {
    backgroundColor: '#0b1120',
  },
  plugins: {
    SystemBars: {
      insetsHandling: 'native',
    },
    BluetoothLe: {
      displayStrings: {
        scanning: '正在扫描小帮 R1...',
        cancel: '取消',
        availableDevices: '选择小帮 R1 设备',
        noDeviceFound: '未找到小帮 R1，请确认已开机且未被其他设备占用',
      },
    },
  },
};

export default config;
