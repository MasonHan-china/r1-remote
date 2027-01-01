export class UserCancelError extends Error {
  constructor(message = '已取消选择蓝牙设备') {
    super(message);
    this.name = 'UserCancelError';
  }
}

export class TransportTimeoutError extends Error {
  constructor(message = '蓝牙写入超时') {
    super(message);
    this.name = 'TransportTimeoutError';
  }
}

export class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

export class ConnectStaleError extends Error {
  constructor(message = '连接请求已被取消或替代') {
    super(message);
    this.name = 'ConnectStaleError';
  }
}

export class TeardownFailedError extends Error {
  constructor(message = '断开旧蓝牙连接失败，请先释放连接后再重试') {
    super(message);
    this.name = 'TeardownFailedError';
  }
}

export class FragmentTransferError extends Error {
  readonly partialSent: boolean;
  constructor(message: string, partialSent: boolean) {
    super(message);
    this.name = 'FragmentTransferError';
    this.partialSent = partialSent;
  }
}
