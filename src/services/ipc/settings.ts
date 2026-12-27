/** settings IPC wrappers and frontend adapters. */

import { invoke } from "../tauriRuntimeBridge";
import type {
  DbAppSetting,
  DbCompareAndSwapAppSettingResult,
} from "./settings.types";

export async function dbGetSetting(key: string): Promise<string | null> {
  return invoke<string | null>("db_get_setting", { key });
}

export async function dbSetSetting(params: {
  key: string;
  value: string;
}): Promise<void> {
  return invoke("db_set_setting", {
    key: params.key,
    value: params.value,
  });
}

export async function dbGetAppSetting(
  key: string,
): Promise<DbAppSetting | null> {
  return invoke<DbAppSetting | null>("db_get_app_setting", { key });
}

export async function dbSetAppSetting(params: {
  key: string;
  valueJson: string;
}): Promise<DbAppSetting> {
  return invoke<DbAppSetting>("db_set_app_setting", {
    key: params.key,
    valueJson: params.valueJson,
  });
}

export async function dbDeleteAppSetting(key: string): Promise<boolean> {
  return invoke<boolean>("db_delete_app_setting", { key });
}

export async function dbCompareAndSwapAppSetting(params: {
  key: string;
  expectedValueJson: string | null;
  valueJson: string;
}): Promise<DbCompareAndSwapAppSettingResult> {
  return invoke<DbCompareAndSwapAppSettingResult>("db_compare_and_swap_app_setting", {
    key: params.key,
    expectedValueJson: params.expectedValueJson,
    valueJson: params.valueJson,
  });
}
