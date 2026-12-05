import { PaymentTokenCipher } from './payment-token-cipher';
import { EnvironmentService } from '../infrastructure/environment/environment.service';

describe('PaymentTokenCipher', () => {
  const environment = {
    getOrThrow: () => Buffer.alloc(32, 7).toString('base64'),
  } as unknown as EnvironmentService;

  it('encrypts with a fresh nonce and authenticates the encrypted token', () => {
    const cipher = new PaymentTokenCipher(environment);
    const first = cipher.encrypt('private-seller-token');
    const second = cipher.encrypt('private-seller-token');
    expect(first).not.toContain('private-seller-token');
    expect(first).not.toBe(second);
    expect(cipher.decrypt(first)).toBe('private-seller-token');
    const bytes = Buffer.from(first, 'base64');
    bytes[bytes.length - 1] ^= 1;
    expect(() => cipher.decrypt(bytes.toString('base64'))).toThrow();
  });

  it('rejects invalid encryption keys rather than weakening encryption', () => {
    const cipher = new PaymentTokenCipher({
      getOrThrow: () => 'too-short',
    } as unknown as EnvironmentService);
    expect(() => cipher.encrypt('secret')).toThrow();
  });
});
