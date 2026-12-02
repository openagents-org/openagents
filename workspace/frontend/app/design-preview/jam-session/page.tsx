import { notFound } from 'next/navigation';
import { SessionMock } from './session-mock';

export default function JamSessionPreview() {
  if (process.env.NODE_ENV !== 'development') notFound();
  return <SessionMock />;
}
