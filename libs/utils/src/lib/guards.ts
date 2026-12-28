import type { Tuple, UnknownObject } from './types';

export const isString = (str: unknown): str is string => typeof str === 'string';
export const isNumber = (num: unknown): num is number => typeof num === 'number';
export const isPositiveFinite = (num: unknown): num is number => isNumber(num) && Number.isFinite(num) && num > 0;
export const isArray = <T>(arr: unknown): arr is T[] => Array.isArray(arr);
export const isObject = (obj: unknown): obj is object => Boolean(obj) && typeof obj === 'object' && !Array.isArray(obj);
export const isUnknownObject = (obj: unknown): obj is UnknownObject => isObject(obj);

export const hasProperty = <K extends string>(object: object, key: K): object is Record<K, unknown> => {
  return key in object;
};

export const hasOwnProperty = <K extends string>(object: object, key: K): object is Record<K, unknown> => {
  return Object.prototype.hasOwnProperty.call(object, key);
};

export const isTuple = <T, N extends number>(array: T[], size: N): array is Tuple<T, N> => {
  return array.length === size;
};

export function isGuid(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

/** Whether a new actor may take this GUID. Those starting with '#' belong to tables. */
export function isReusableGuid(value: unknown): value is string {
  return isGuid(value) && !value.startsWith('#');
}
