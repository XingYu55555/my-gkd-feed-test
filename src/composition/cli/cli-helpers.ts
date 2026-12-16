import { ErrorCode, ExitCode, FatalError } from "../../contracts/index.js";

export const MAX_INT32_TIMEOUT_MS = 2_147_483_647;

export function parsePositiveIntOption(
  raw: string | undefined,
  flagName: string,
  minValue = 1,
  maxValue?: number
): number | undefined {
  if (raw === undefined) return undefined;
  const rangeDesc =
    maxValue !== undefined ? `integer in [${minValue}, ${maxValue}]` : `integer >= ${minValue}`;
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new FatalError(
      ErrorCode.ERR_INVALID_CONFIG,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      `Invalid ${flagName} value '${raw}': expected ${rangeDesc}`
    );
  }
  const parsed = Number(trimmed);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < minValue ||
    (maxValue !== undefined && parsed > maxValue)
  ) {
    throw new FatalError(
      ErrorCode.ERR_INVALID_CONFIG,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      `Invalid ${flagName} value '${raw}': expected ${rangeDesc}`
    );
  }
  return parsed;
}

export function createListOptionCollector(
  flagName: string
): (val: string, prev: string[]) => string[] {
  return (val: string, prev: string[]): string[] => {
    const rawParts = val.split(",");
    const parts: string[] = [];
    for (const raw of rawParts) {
      const trimmed = raw.trim();
      if (trimmed.length === 0) {
        throw new FatalError(
          ErrorCode.ERR_INVALID_CONFIG,
          ExitCode.INVALID_INPUT_OR_CONTRACT,
          `Invalid ${flagName} value '${val}': empty filter value is not allowed`
        );
      }
      parts.push(trimmed);
    }
    return [...prev, ...parts];
  };
}
