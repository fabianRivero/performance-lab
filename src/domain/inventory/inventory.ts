/**
 * Tipos del dominio de inventario y reserva.
 *
 * El M2 (carrera de concurrencia) necesita modelar la reserva de stock de
 * forma que el dominio sea independiente del mecanismo de persistencia. Por
 * eso los tipos van aparte de los modulos que los usan.
 *
 * REGLA: este archivo no importa nada de `pg`, de Redis ni de Node. Solo
 * tipos. Es la misma disciplina que aplica el TFM (backend/tienda/domain/
 * con el test AST que garantiza que no importa Django), y el motivo por el
 * que se puede testear el dominio sin base de datos.
 */

/** Identificador de producto. */
export type ProductId = number;

/**
 * Cantidad solicitada en una reserva.
 *
 * Es un entero positivo por invariante: no tiene sentido reservar 0 o -3
 * unidades. El tipo lo hace explicito en la firma, y el constructor lo
 * verifica en runtime.
 */
export type ReservationQuantity = number & { readonly __brand: 'ReservationQuantity' };

export const MIN_RESERVABLE_QUANTITY = 1;

/**
 * Construye una cantidad reservable validando la invariante.
 *
 * Lanza si la cantidad no es un entero positivo. Es preferible fallar en el
 * borde del dominio que dejar que un valor invalido llegue a la base de
 * datos y falle alli, tres capas mas abajo y con un mensaje peor.
 */
export function reservationQuantity(value: number): ReservationQuantity {
  if (!Number.isInteger(value) || value < MIN_RESERVABLE_QUANTITY) {
    throw new RangeError(
      `reservationQuantity: se requiere un entero >= ${MIN_RESERVABLE_QUANTITY}, se recibio ${value}`,
    );
  }
  return value as ReservationQuantity;
}

/** Resultado de intentar reservar stock. */
export type ReservationOutcome =
  { ok: true; remaining: number } | { ok: false; reason: 'insufficient_stock'; available: number };

/**
 * Decide si una reserva puede satisfacerse sobre el stock disponible.
 *
 * ESTA ES LA LOGICA QUE EL M2 CONCURRENTE DEBE RESPETAR.
 *
 * La version ingenua hace exactamente esto, y por eso tiene la carrera: lee
 * el stock, comprueba que alcanza, y luego descuenta. Entre la lectura y el
 * descuento, otra transaccion puede haber consumido el mismo stock.
 *
 * Esta funcion es pura y no toca la base de datos: es la INTENCION de la
 * reserva. El M2 implementa dos formas de ejecutarla (naive y con locking),
 * y ambas deben producir el mismo resultado logico. Esa equivalencia es lo
 * que los tests comparan.
 */
export function evaluateReservation(
  available: number,
  requested: ReservationQuantity,
): ReservationOutcome {
  if (available >= requested) {
    return { ok: true, remaining: available - requested };
  }
  return { ok: false, reason: 'insufficient_stock', available };
}

/**
 * Stock de un producto, con su version para optimistic locking.
 *
 * La version se incrementa en cada escritura. El patron de optimistic
 * locking compara la version leida con la de la fila al escribir: si
 * cambiaron, otro writer actuo y la operacion se reintenta o se falla.
 */
export interface InventorySnapshot {
  productId: ProductId;
  stock: number;
  version: number;
}

/** Error de inventario cuando una operacion excede lo permitido. */
export class InventoryError extends Error {
  readonly productId: ProductId;
  readonly attempted: number;
  readonly available: number;

  constructor(productId: ProductId, attempted: number, available: number) {
    super(
      `Stock insuficiente para el producto ${productId}: se pidieron ${attempted} y hay ${available}`,
    );
    this.name = 'InventoryError';
    this.productId = productId;
    this.attempted = attempted;
    this.available = available;
  }
}
