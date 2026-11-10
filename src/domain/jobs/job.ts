/**
 * Dominio de trabajos en background.
 *
 * La base del M4. Un trabajo pesado (generar un PDF, enviar un email,
 * recalcular un reporte) no puede ejecutarse en el hilo de la peticion
 * HTTP: si tarda 3 segundos, el usuario espera 3 segundos; si tarda 30, el
 * worker HTTP queda ocupado y el servicio deja de responder.
 *
 * EL MODELO DE ESTE DOMINIO
 * -------------------------
 * Un trabajo tiene un ESTADO, no una-bandera. La transicion de estados es
 * explicita y validada, y una transicion invalida es un error de
 * programacion, no algo que se ignora en silencio.
 *
 *   pending  -> running   -> completed
 *                        -> failed
 *               failed   -> pending   (reintento)
 *
 * Por que un estado y no una bandera `done: boolean`: porque un trabajo
 * fallido no esta "hecho", y un reintento necesita saber por que fallo y
 * cuantas veces fallo. Con una bandera, esas tres preguntas no tienen
 * respuesta.
 */

/** Estados posibles de un trabajo. */
export type JobStatus = 'pending' | 'running' | 'completed' | 'failed';

/**
 * Transiciones validas de estado.
 *
 * Es una tabla, no una cadena de if: el conjunto de transiciones validas se
 * lee de un vistazo y se puede verificar exhaustivamente con un test.
 */
export const ALLOWED_TRANSITIONS: Readonly<Record<JobStatus, readonly JobStatus[]>> = {
  pending: ['running'],
  running: ['completed', 'failed'],
  failed: ['pending'],
  completed: [],
};

/** Error de transicion de estado invalida. */
export class InvalidJobTransitionError extends Error {
  readonly from: JobStatus;
  readonly to: JobStatus;

  constructor(from: JobStatus, to: JobStatus) {
    super(
      `Transicion de estado invalida para un trabajo: ${from} -> ${to}. ` +
        `Validas desde ${from}: ${ALLOWED_TRANSITIONS[from].join(', ') || '(ninguna, estado terminal)'}`,
    );
    this.name = 'InvalidJobTransitionError';
    this.from = from;
    this.to = to;
  }
}

/**
 * Indica si una transicion de estado es valida.
 */
export function canTransition(from: JobStatus, to: JobStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/**
 * Aplica una transicion de estado, validandola.
 *
 * Lanza si la transicion no es valida. Es preferible que el error aparezca
 * en el punto exacto donde se escribio la transicion invalida, con el
 * mensaje que dice cuales eran las validas, que tener un trabajo en un
 * estado imposible que nadie puede explicar.
 */
export function transition(from: JobStatus, to: JobStatus): JobStatus {
  if (!canTransition(from, to)) {
    throw new InvalidJobTransitionError(from, to);
  }
  return to;
}

/** Identificador de un trabajo. */
export type JobId = string;

/** Tipo de trabajo que el sistema sabe procesar. */
export type JobType = 'generate-report' | 'send-email' | 'recalculate-summary';

/** Prioridad de un trabajo. */
export type JobPriority = 'low' | 'normal' | 'high';

/**
 * Un trabajo en la cola.
 *
 * `attempt` cuenta los intentos: un trabajo que fallo 3 veces no es lo mismo
 * que uno que fallo una. El limite de reintentos es lo que evita que un
 * trabajo mal formado entre en un ciclo infinito.
 */
export interface Job {
  id: JobId;
  type: JobType;
  status: JobStatus;
  priority: JobPriority;
  /** Numero de intentos ya realizados. */
  attempt: number;
  /** Payload especifico del tipo de trabajo. */
  payload: Record<string, unknown>;
  /** Momento de creacion. */
  createdAt: Date;
  /** Ultimo error, si lo hubo. */
  lastError?: string;
}

/** Maximo de intentos antes de abandonar un trabajo. */
export const MAX_JOB_ATTEMPTS = 3;

/** Error de intento excedido. */
export class MaxAttemptsExceededError extends Error {
  readonly jobId: JobId;
  readonly attempts: number;

  constructor(jobId: JobId, attempts: number) {
    super(`El trabajo ${jobId} supero el maximo de ${attempts} intentos`);
    this.name = 'MaxAttemptsExceededError';
    this.jobId = jobId;
    this.attempts = attempts;
  }
}

/**
 * Crea un trabajo nuevo, en estado pending.
 *
 * El attempt arranca en 0: todavia no se intento ejecutarlo.
 */
export function createJob(
  id: JobId,
  type: JobType,
  payload: Record<string, unknown>,
  priority: JobPriority = 'normal',
  now: Date = new Date(),
): Job {
  return {
    id,
    type,
    status: 'pending',
    priority,
    attempt: 0,
    payload,
    createdAt: now,
  };
}

/**
 * Decide si un trabajo se puede reintentar.
 *
 * Un trabajo fallido se reintenta mientras no haya agotado los intentos.
 * Un trabajo completado o en curso no se reintenta nunca.
 */
export function canRetry(job: Job): boolean {
  return job.status === 'failed' && job.attempt < MAX_JOB_ATTEMPTS;
}

/**
 * Devuelve el siguiente estado de un trabajo tras un intento fallido.
 *
 * Lanza si el trabajo no se puede reintentar: es preferible fallar aqui,
 * con el motivo, que encolar un trabajo que va a fallar igual y ensuciar la
 * cola.
 */
export function nextStateAfterFailure(job: Job): JobStatus {
  if (!canRetry(job)) {
    throw new MaxAttemptsExceededError(job.id, job.attempt);
  }
  return transition('failed', 'pending');
}

/**
 * Compara dos trabajos por prioridad y antiguedad, para elegir el siguiente
 * a procesar.
 *
 * Orden: mayor prioridad primero; a igual prioridad, el mas antiguo primero
 * (FIFO). El FIFO dentro de la misma prioridad es lo que evita que un
 * trabajo viejo quede infinitamente postergado por una oleada de jobs
 * nuevos.
 */
export function compareJobs(a: Job, b: Job): number {
  const priorityRank: Record<JobPriority, number> = { high: 0, normal: 1, low: 2 };
  const byPriority = priorityRank[a.priority] - priorityRank[b.priority];
  if (byPriority !== 0) {
    return byPriority;
  }
  return a.createdAt.getTime() - b.createdAt.getTime();
}

/**
 * Selecciona los trabajos que deben ejecutarse ahora.
 *
 * Devuelve como maximo `limit` trabajos, ordenados por prioridad y
 * antiguedad. La cola se ordena una vez por paso del worker, no por job: si
 * se ordenara en cada extraccion, el costo seria O(n log n) por job.
 */
export function selectJobs(jobs: Job[], limit: number): Job[] {
  return [...jobs].sort(compareJobs).slice(0, Math.max(0, limit));
}

/**
 * Resultado de ejecutar un trabajo.
 */
export interface JobExecutionResult {
  job: Job;
  /** true si el trabajo se completo. */
  succeeded: boolean;
  /** Error, si fallo. */
  error?: string;
  /** Milisegundos que tardo. */
  durationMs: number;
}

/**
 * Ejecuta un trabajo aplicando las transiciones de estado correctas.
 *
 * La funcion de ejecucion es inyectada: el modulo se prueba sin hacer
 * trabajo real, y el mecanismo de la cola se prueba de forma independiente.
 *
 * SEGUIMIENTO DE LAS TRANSICIONES:
 *   pending -> running -> completed  (exito)
 *   pending -> running -> failed     (fallo, con reintento disponible)
 */
export async function executeJob(
  job: Job,
  work: (job: Job) => Promise<void>,
  now: Date = new Date(),
): Promise<JobExecutionResult> {
  const started = now.getTime();

  // pending -> running
  const running: Job = {
    ...job,
    status: transition(job.status, 'running'),
    attempt: job.attempt + 1,
  };

  try {
    await work(running);

    // running -> completed
    const completed: Job = { ...running, status: transition('running', 'completed') };
    return {
      job: completed,
      succeeded: true,
      durationMs: now.getTime() - started,
    };
  } catch (error) {
    // running -> failed
    const message = error instanceof Error ? error.message : String(error);
    const failed: Job = { ...running, status: transition('running', 'failed'), lastError: message };
    return {
      job: failed,
      succeeded: false,
      error: message,
      durationMs: now.getTime() - started,
    };
  }
}
