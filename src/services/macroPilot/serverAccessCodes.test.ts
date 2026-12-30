import { expect, test } from 'bun:test';
import { keyCheck, readDeviceCode, writeDeviceCode } from './serverAccessCodes';

// `macro-server authorize-device` reads this text on the machine. The same example
// is in `connect/local_access/tests.rs`.
const DEVICE = 'macro-device-1:eyJhY2NvdW50X2lkIjoiYWNjb3VudC1hbGljZSIsImRldmljZV9pZCI6ImRldmljZS1uZXctMDEiLCJsYWJlbCI6IlBvcnRhYmxlIGTigJlBbGljZSIsInB1YmxpY19rZXkiOiJCd2NIQndjSEJ3Y0hCd2NIQndjSEJ3Y0hCd2NIQndjSEJ3Y0hCd2NIQndjIiwicmVsYXlfb3JpZ2luIjoiaHR0cHM6Ly9yZWxheS5leGFtcGxlIiwic2Vzc2lvbl9pZCI6InNlc3Npb24tbmV3LTAxIn0';

test('the server reads the code and the check that this computer shows', () => {
  const device = { relay_origin: 'https://relay.example', account_id: 'account-alice', session_id: 'session-new-01', device_id: 'device-new-01',
    label: 'Portable d’Alice', public_key: Buffer.alloc(32, 7).toString('base64url') };
  expect(writeDeviceCode(device)).toBe(DEVICE);
  expect(readDeviceCode(DEVICE)).toEqual(device);
  expect(keyCheck(device.public_key)).toBe('3fda 7faa 97ac e12a');
});
