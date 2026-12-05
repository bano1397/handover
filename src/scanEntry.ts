// Queue consumer (async events v2): a plain function; pushed data is on event.body.
import { scanConsumer } from './index';

export async function handler(event: { body?: Record<string, unknown> }) {
  console.log('CONSUMER start', JSON.stringify(event?.body ?? {}));
  try {
    await scanConsumer({ body: event?.body });
    console.log('CONSUMER done', JSON.stringify(event?.body ?? {}));
  } catch (e) {
    console.error('CONSUMER failed', e instanceof Error ? `${e.name}: ${e.message}` : String(e));
    throw e;
  }
}
