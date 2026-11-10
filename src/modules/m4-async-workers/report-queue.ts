import { randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import {
  createJob,
  executeJob,
  nextStateAfterFailure,
  selectJobs,
  type Job,
  type JobId,
  type JobPriority,
  type JobType,
} from '../../domain/jobs/job.js';

/**
 * Modulo M4 - Ciclo HTTP bloqueante vs. workers en background.
 *
 * PROBLEMA
 * --------
 * Un endpoint genera un reporte PDF y envia un email. El trabajo tarda 3
 * segundos. El cliente espera 3 segundos.
 *
 * Con 50 clientes simultaneos, el servidor tiene 50 hilos ocupados
 * esperando. Si Node tiene un solo hilo de event loop por proceso (que es lo
 * que pasa con el modelo async de Node), el servicio deja de responder
 * CUALQUIER otra peticion, incluso las que no generan reportes.
 *
 * El sintoma en produccion no es "tarda 3 segundos": es "el servicio se
 * cae cuando hay trafico". Y lo primero que el equipo culpa es la base de
 * datos.
 *
 * SOLUCION
 * --------
 * El request NO hace el trabajo. Encola el trabajo y responde 202 Accepted
 * con un id para consultar el estado. El trabajo lo ejecuta un worker, en
 * background, con su propio ritmo.
 *
 * DOS MECANISMOS, MISMO RESULTADO LOGICO
 * -------------------------------------
 *   - Modo naive:   el request hace el trabajo en el hilo HTTP. Bloquea.
 *   - Modo async:   el request encola (Redis) y responde 202. Un worker
 *                   saca el trabajo de la cola y lo ejecuta.
 *
 * El resultado logico observable es el mismo: el trabajo se completa y su
 * resultado esta disponible. Lo que cambia es el tiempo de respuesta del
 * request y lo que el servidor hace mientras tanto.
 *
 * El cierre del ciclo (consultar el estado) es lo que hace que el modo async
 * sea usable: un 202 sin forma de consultar el resultado es una caja negra.
 */

/** Como se encola un trabajo. */
export type EnqueueMode = 'blocking' | 'async';

/** Respuesta del endpoint de generacion de reportes. */
export interface ReportResponse {
  /** Codigo de estado HTTP que corresponde al modo. */
  statusCode: 200 | 202;
  /** Identificador del trabajo, para consultar el estado. */
  jobId: JobId;
  /** Estado del trabajo al responder. */
  jobStatus: string;
  /** Duracion del request, en milisegundos. */
  durationMs: number;
  /** Resultado, si el trabajo llego a completarse dentro del request. */
  result?: string | undefined;
}

/** Clave de Redis donde se guarda el estado de los trabajos. */
const JOB_STATUS_KEY = 'jobs:status';
/** Clave de Redis donde vive la cola de trabajos pendientes. */
const JOB_QUEUE_KEY = 'jobs:queue';

/** Trabajo que el worker ejecuta. */
export type JobWork = (job: Job) => Promise<void>;

/**
 * Simula el trabajo pesado: un reporte.
 *
 * Es una funcion inyectada para poder medir el modo bloqueante sin esperar
 * de verdad, y para que el test pueda usar duraciones deterministas.
 */
export function createReportWork(durationMs: number): JobWork {
  return async () => {
    await new Promise((resolve) => setTimeout(resolve, durationMs));
  };
}

/**
 * MODO BLOQUEANTE - el request hace el trabajo.
 *
 * El handler espera a que el trabajo termine y recien ahi responde. El
 * tiempo de respuesta del cliente es la duracion del trabajo, y el hilo
 * HTTP queda ocupado durante ese tiempo.
 */
export async function generateReportBlocking(
  work: JobWork,
  options: { type?: JobType; payload?: Record<string, unknown> } = {},
): Promise<ReportResponse> {
  const started = Date.now();

  const job = createJob(
    `job_${randomUUID()}`,
    options.type ?? 'generate-report',
    options.payload ?? {},
  );

  const result = await executeJob(job, work);

  return {
    statusCode: 200,
    jobId: result.job.id,
    jobStatus: result.job.status,
    durationMs: Date.now() - started,
    result: result.succeeded ? 'reporte generado' : undefined,
  };
}

/**
 * MODO ASINCRONICO - el request encola y responde 202.
 *
 * El request encola el trabajo en Redis y responde de inmediato con el id
 * para consultar el estado. El tiempo de respuesta es el de encolar, que
 * es de milisegundos, no de segundos.
 */
export async function generateReportAsync(
  redis: Redis,
  options: { type?: JobType; payload?: Record<string, unknown>; priority?: JobPriority } = {},
): Promise<ReportResponse> {
  const started = Date.now();

  const job = createJob(
    `job_${randomUUID()}`,
    options.type ?? 'generate-report',
    options.payload ?? {},
    options.priority ?? 'normal',
  );

  // El estado se guarda ANTES de encolar: si el worker toma el trabajo
  // antes de que el estado exista, el cliente no podria consultarlo.
  await redis.hset(`${JOB_STATUS_KEY}:${job.id}`, {
    status: job.status,
    type: job.type,
    attempt: String(job.attempt),
    createdAt: job.createdAt.toISOString(),
    payload: JSON.stringify(job.payload),
  });

  await redis.rpush(JOB_QUEUE_KEY, JSON.stringify(job));

  return {
    statusCode: 202,
    jobId: job.id,
    jobStatus: job.status,
    // El request no espera al trabajo: por eso el tiempo es minimo.
    durationMs: Date.now() - started,
  };
}

/**
 * Estado actual de un trabajo, para que el cliente pueda consultar.
 */
export interface JobStatusView {
  id: JobId;
  status: string;
  type: string;
  attempt: number;
  error?: string | undefined;
  createdAt: string;
}

/**
 * Consulta el estado de un trabajo.
 *
 * Es lo que convierte el 202 en algo usable: el cliente recibe un id y
 * puede preguntar que paso.
 */
export async function getJobStatus(redis: Redis, jobId: JobId): Promise<JobStatusView | undefined> {
  const data = await redis.hgetall(`${JOB_STATUS_KEY}:${jobId}`);
  if (!data || Object.keys(data).length === 0) {
    return undefined;
  }

  return {
    id: jobId,
    status: data['status'] ?? 'unknown',
    type: data['type'] ?? 'unknown',
    attempt: Number(data['attempt'] ?? 0),
    error: data['lastError'],
    createdAt: data['createdAt'] ?? '',
  };
}

/**
 * Worker: saca trabajos de la cola y los ejecuta.
 *
 * Es un ciclo que se corre en background. Cada iteracion:
 *   1. Saca hasta `batchSize` trabajos de la cola (BLPOP para no esperar
 *      con polling).
 *   2. Los ejecuta.
 *   3. Actualiza su estado.
 *
 * La cola usa una LISTA de Redis, no un SET: el orden importa (FIFO dentro
 * de la misma prioridad) y la lista lo da gratis.
 */
export interface WorkerResult {
  /** Jobs procesados en esta iteracion. */
  processed: number;
  /** Jobs completados con exito. */
  succeeded: number;
  /** Jobs que fallaron. */
  failed: number;
  /** Jobs que reintentaron. */
  retried: number;
  /** Duracion total de la iteracion. */
  durationMs: number;
}

export async function runWorkerOnce(
  redis: Redis,
  work: JobWork,
  options: { batchSize?: number; blockMs?: number } = {},
): Promise<WorkerResult> {
  const started = Date.now();
  const batchSize = options.batchSize ?? 10;
  const blockMs = options.blockMs ?? 0;

  // CUIDADO CON EL TIMEOUT DE BLPOP: en Redis, un timeout de 0 significa
  // "esperar para siempre", NO "volver inmediatamente". Con blockMs=0 el
  // worker se colgaba en la primera llamada y el test daba timeout.
  //
  // Por eso, cuando no hay timeout que esperar (blockMs = 0), se usa LPOP,
  // que es no bloqueante y devuelve null si la cola esta vacia. El BLPOP
  // bloqueante solo se usa cuando el worker DEBE esperar a que haya
  // trabajo, que es el caso de un daemon en produccion.
  const payloads: string[] = [];

  if (blockMs > 0) {
    // Bloqueante: espera hasta blockMs milisegundos a que haya trabajo.
    const first = await redis.blpop(JOB_QUEUE_KEY, blockMs);
    if (first) {
      payloads.push(first[1] ?? '');
    }
  } else {
    // No bloqueante: devuelve null si la cola esta vacia.
    const first = await redis.lpop(JOB_QUEUE_KEY);
    if (first) {
      payloads.push(first);
    }
  }

  // El resto del lote se saca sin bloquear: si la cola se vacia a mitad de
  // camino, el lote es simplemente mas chico.
  for (let i = payloads.length; i < batchSize; i += 1) {
    const next = await redis.lpop(JOB_QUEUE_KEY);
    if (!next) {
      break;
    }
    payloads.push(next);
  }

  if (payloads.length === 0) {
    return { processed: 0, succeeded: 0, failed: 0, retried: 0, durationMs: Date.now() - started };
  }

  const jobs = payloads
    .map((p) => {
      try {
        return JSON.parse(p) as Job;
      } catch {
        return undefined;
      }
    })
    .filter((j): j is Job => j !== undefined);

  let succeeded = 0;
  let failed = 0;
  let retried = 0;

  for (const job of jobs) {
    const result = await executeJob(job, work);

    await redis.hset(`${JOB_STATUS_KEY}:${job.id}`, {
      status: result.job.status,
      attempt: String(result.job.attempt),
    });

    if (result.succeeded) {
      succeeded += 1;
      await redis.hset(`${JOB_STATUS_KEY}:${job.id}`, { result: 'ok' });
      continue;
    }

    failed += 1;
    await redis.hset(`${JOB_STATUS_KEY}:${job.id}`, {
      status: result.job.status,
      lastError: result.error ?? '',
    });

    // El reintento devuelve el trabajo a la cola, si el dominio lo permite.
    //
    // El trabajo fallado tiene que pasar por 'pending' antes de volver a
    // la cola: la transicion valida es failed -> pending, y despues
    // pending -> running. Encolar el trabajo directamente en 'failed'
    // haria que el siguiente intento pidiera una transicion invalida
    // (failed -> running) y el trabajo se perderia.
    try {
      const nextState = nextStateAfterFailure(result.job);
      const requeued: Job = { ...result.job, status: nextState };

      await redis.hset(`${JOB_STATUS_KEY}:${job.id}`, { status: nextState });
      await redis.rpush(JOB_QUEUE_KEY, JSON.stringify(requeued));
      retried += 1;
    } catch {
      // Se agotaron los intentos: el trabajo queda en failed y no vuelve
      // a la cola. Un trabajo que falla siempre no debe ensuciar la cola
      // para siempre.
    }
  }

  return {
    processed: jobs.length,
    succeeded,
    failed,
    retried,
    durationMs: Date.now() - started,
  };
}

/**
 * Ejecuta el worker hasta vaciar la cola.
 *
 * Es lo que usan los tests y el comando de demostracion: no un daemon
 * infinito, sino "procesa lo que haya ahora".
 */
export async function drainQueue(
  redis: Redis,
  work: JobWork,
  maxIterations = 20,
): Promise<WorkerResult> {
  const total: WorkerResult = {
    processed: 0,
    succeeded: 0,
    failed: 0,
    retried: 0,
    durationMs: 0,
  };

  for (let i = 0; i < maxIterations; i += 1) {
    const iteration = await runWorkerOnce(redis, work);
    total.processed += iteration.processed;
    total.succeeded += iteration.succeeded;
    total.failed += iteration.failed;
    total.retried += iteration.retried;
    total.durationMs += iteration.durationMs;

    if (iteration.processed === 0) {
      break;
    }
  }

  return total;
}

/**
 * Limpia la cola y los estados. Para tests.
 */
export async function clearJobs(redis: Redis): Promise<void> {
  await redis.del(JOB_QUEUE_KEY);
  const keys = await redis.keys(`${JOB_STATUS_KEY}:*`);
  if (keys.length > 0) {
    await redis.del(...keys);
  }
}

/**
 * Cuantos trabajos hay pendientes en la cola.
 */
export async function queueLength(redis: Redis): Promise<number> {
  return redis.llen(JOB_QUEUE_KEY);
}

/**
 * Selecciona los trabajos con mayor prioridad de una lista.
 *
 * Se usa cuando hay que decidir el orden de procesamiento de un lote ya
 * extraido.
 */
export { selectJobs };
