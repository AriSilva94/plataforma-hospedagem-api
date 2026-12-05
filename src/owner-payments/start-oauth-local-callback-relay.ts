import { createOAuthLocalCallbackRelay } from './oauth-local-callback-relay';

if (process.env.NODE_ENV === 'production') {
  throw new Error('O retorno local de OAuth é exclusivo do desenvolvimento.');
}

const server = createOAuthLocalCallbackRelay(Number(process.env.PORT ?? 3030));
server.on('error', () => {
  process.stderr.write(
    'Não foi possível iniciar o retorno OAuth local na porta 3040.\n',
  );
  process.exitCode = 1;
});
server.listen(3040, '127.0.0.1', () => {
  process.stdout.write(
    'Retorno OAuth local ativo em 127.0.0.1:3040; somente o callback OAuth e o webhook do Mercado Pago estão disponíveis.\n',
  );
});
process.on('SIGINT', () => server.close());
process.on('SIGTERM', () => server.close());
