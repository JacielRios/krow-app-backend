import { notFound } from 'next/navigation';
import { CardCheckout } from '../../../components/payments/CardCheckout';

const BOOKING_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const metadata = {
  title: 'Pagar reserva',
  robots: { index: false, follow: false },
  referrer: 'no-referrer' as const,
};

export default async function PayBookingPage({
  params,
}: {
  params: Promise<{ bookingId: string }>;
}) {
  const { bookingId } = await params;
  if (!BOOKING_ID.test(bookingId)) notFound();
  return <CardCheckout bookingId={bookingId.toLowerCase()} />;
}
