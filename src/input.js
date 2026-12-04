export class InputValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InputValidationError';
    this.code = 'INPUT_INVALID';
  }
}

const REQUIRED_ARRAYS = [
  ['incidentEvents', '事故事件'],
  ['impactScopes', '影响范围时间线'],
  ['sloDefinitions', 'SLO 定义'],
  ['recoveryEvents', '恢复事件'],
];

export function validateInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new InputValidationError('输入必须是一个 JSON 对象');
  }

  for (const [key, label] of REQUIRED_ARRAYS) {
    if (!Array.isArray(input[key]) || input[key].length === 0) {
      throw new InputValidationError(`缺少必需输入 ${key}（${label}）：需要非空数组`);
    }
  }

  if (
    input.notificationRouting === undefined ||
    input.notificationRouting === null ||
    typeof input.notificationRouting !== 'object' ||
    Array.isArray(input.notificationRouting)
  ) {
    throw new InputValidationError('缺少必需输入 notificationRouting（通知路由）：需要对象，例如 { "SEV-1": [...] }');
  }

  input.incidentEvents.forEach((event, index) => {
    if (!event || typeof event !== 'object' || typeof event.id !== 'string' || typeof event.at !== 'string' || typeof event.type !== 'string') {
      throw new InputValidationError(`incidentEvents[${index}] 必须包含字符串字段 id、at、type`);
    }
  });

  input.impactScopes.forEach((scope, index) => {
    if (!scope || typeof scope !== 'object' || typeof scope.at !== 'string') {
      throw new InputValidationError(`impactScopes[${index}] 必须包含 at 时间字符串`);
    }
  });

  input.sloDefinitions.forEach((slo, index) => {
    if (!slo || typeof slo !== 'object' || typeof slo.id !== 'string' || typeof slo.serviceId !== 'string') {
      throw new InputValidationError(`sloDefinitions[${index}] 必须包含 id 与 serviceId 字符串`);
    }
  });

  input.recoveryEvents.forEach((event, index) => {
    if (!event || typeof event !== 'object' || typeof event.id !== 'string' || typeof event.at !== 'string') {
      throw new InputValidationError(`recoveryEvents[${index}] 必须包含 id 与 at 时间字符串`);
    }
  });

  if (input.legacySystem !== undefined && input.legacySystem !== null) {
    if (typeof input.legacySystem !== 'object' || Array.isArray(input.legacySystem)) {
      throw new InputValidationError('legacySystem 必须是对象（旧通知/预算系统的配置与实际发送记录）');
    }
    if (input.legacySystem.sentNotifications !== undefined && !Array.isArray(input.legacySystem.sentNotifications)) {
      throw new InputValidationError('legacySystem.sentNotifications 必须是数组');
    }
  }

  return input;
}
