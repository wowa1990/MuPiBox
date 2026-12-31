import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { fanOnHatPin, hatPinsHeld, MUPIHAT_PINS } from './app-api/extension-resources'

// The fan must not share a pin with a switched-on MuPiHAT: on 18 (the amplifier's I2S bit clock) the box plays no sound

const cfg = (hat: unknown, fan: unknown, gpio: unknown) => ({ mupihat: { hat_active: hat }, fan: { fan_active: fan, fan_gpio: gpio } })

describe('MuPiHAT pins and the fan', () => {
  it('holds the I2S, I2C and amplifier pins only while it is on', () => {
    assert.deepStrictEqual(hatPinsHeld(cfg(true, false, '12')), MUPIHAT_PINS)
    assert.deepStrictEqual(hatPinsHeld(cfg('true', false, '12')), MUPIHAT_PINS)
    assert.deepStrictEqual(hatPinsHeld(cfg(false, false, '12')), [])
    assert.deepStrictEqual(hatPinsHeld(undefined), [])
    assert.ok(MUPIHAT_PINS.includes(18))
  })
  it('names the fan pin only when the fan is on, the HAT is on and the pin is one of the HAT', () => {
    assert.strictEqual(fanOnHatPin(cfg(true, true, '18')), 18)
    assert.strictEqual(fanOnHatPin(cfg(true, true, 21)), 21)
    assert.strictEqual(fanOnHatPin(cfg(true, true, '12')), null)
    assert.strictEqual(fanOnHatPin(cfg(true, false, '18')), null)
    assert.strictEqual(fanOnHatPin(cfg(false, true, '18')), null)
    assert.strictEqual(fanOnHatPin(cfg(true, true, 'abc')), null)
    assert.strictEqual(fanOnHatPin(undefined), null)
  })
})
