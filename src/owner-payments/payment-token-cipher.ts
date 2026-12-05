import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { EnvironmentService } from '../infrastructure/environment/environment.service';

@Injectable()
export class PaymentTokenCipher {
  constructor(private readonly environment: EnvironmentService) {}

  encrypt(value: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key(), nonce);
    const ciphertext = Buffer.concat([
      cipher.update(value, 'utf8'),
      cipher.final(),
    ]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString(
      'base64',
    );
  }

  decrypt(value: string): string {
    try {
      const bytes = Buffer.from(value, 'base64');
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.key(),
        bytes.subarray(0, 12),
      );
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([
        decipher.update(bytes.subarray(28)),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new ServiceUnavailableException(
        'Não foi possível acessar a conexão de pagamento.',
      );
    }
  }

  private key(): Buffer {
    const encoded = this.environment.getOrThrow(
      'MERCADO_PAGO_TOKEN_ENCRYPTION_KEY',
    );
    const key = Buffer.from(encoded, 'base64');
    if (key.length !== 32 || key.toString('base64') !== encoded) {
      throw new ServiceUnavailableException(
        'Configuração da conexão de pagamento indisponível.',
      );
    }
    return key;
  }
}
