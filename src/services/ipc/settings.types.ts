import type {
AppSettingRecord as NativeDbAppSetting,
CompareAndSwapAppSettingResult as NativeDbCompareAndSwapAppSettingResult
} from '../../types/generated/ipc';

/** settings IPC contracts and explicit frontend adaptations of generated native bindings. */

export type DbAppSetting = NativeDbAppSetting;

export type DbCompareAndSwapAppSettingResult = NativeDbCompareAndSwapAppSettingResult;
