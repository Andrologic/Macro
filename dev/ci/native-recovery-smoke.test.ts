import { expect, test } from 'bun:test';
import { NATIVE_RECOVERY_TESTS } from './native-recovery-smoke.mjs';

test('pins native updater success and failure, migration, and recovery regressions', () => {
  expect(NATIVE_RECOVERY_TESTS.filter((name) => name.startsWith('app_updates::'))).toHaveLength(2);
  expect(NATIVE_RECOVERY_TESTS.some((name) => name.startsWith('db::'))).toBe(true);
  expect(NATIVE_RECOVERY_TESTS).toContain('profile_startup::tests::queued_operations_do_not_block_the_profile_or_updater');
  expect(NATIVE_RECOVERY_TESTS).toContain('profile_startup::tests::interrupted_legacy_restore_blocks_writes_even_with_an_unreadable_journal');
  expect(NATIVE_RECOVERY_TESTS.some((name) => name.startsWith('fs::operations::'))).toBe(true);
  expect(NATIVE_RECOVERY_TESTS.some((name) => name.startsWith('commands::skills::'))).toBe(true);
});
