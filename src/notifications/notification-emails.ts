import {
  EmailMessage,
  heading,
  layout,
  escapeHtml,
  paragraph,
} from '../auth/email-templates';
import { NotificationType } from '../generated/prisma/client';

export type NotificationContext = {
  roomTitle: string;
  checkIn: Date;
  checkOut: Date;
};

function formatDay(date: Date): string {
  const day = String(date.getUTCDate()).padStart(2, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${day}/${month}`;
}

export function notificationMessage(
  type: NotificationType,
  { roomTitle, checkIn, checkOut }: NotificationContext,
): string {
  const period = `${formatDay(checkIn)} a ${formatDay(checkOut)}`;
  switch (type) {
    case NotificationType.RESERVATION_CONFIRMED:
      return `Reserva confirmada: ${roomTitle}, ${period}.`;
    case NotificationType.RESERVATION_RECEIVED:
      return `Nova reserva confirmada em ${roomTitle}, ${period}.`;
    case NotificationType.RESERVATION_EXPIRED:
      return `O prazo de pagamento da reserva em ${roomTitle} terminou e as datas foram liberadas.`;
    case NotificationType.RESERVATION_CANCELLED:
      return `A reserva em ${roomTitle}, ${period}, foi cancelada.`;
    case NotificationType.PAYMENT_REFUNDED:
      return `O pagamento da reserva em ${roomTitle} foi estornado.`;
  }
}

export function notificationEmail(
  type: NotificationType,
  context: NotificationContext,
): EmailMessage {
  const message = notificationMessage(type, context);
  const title = 'Atualização da sua reserva';

  return {
    subject: message,
    text: message,
    html: layout({
      title,
      preheader: message,
      content: [heading(title), paragraph(escapeHtml(message))].join('\n'),
      reason:
        'Você recebeu este e-mail porque há uma atualização em uma reserva da sua conta CliqueQuarto.',
    }),
  };
}
