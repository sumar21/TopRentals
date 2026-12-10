// Mock DataApi adapter: in-memory copies of services/mock/data.ts, mutated in place.
// One instance = one isolated "session" (structuredClone at construction time).
// ~150ms artificial latency on every call so loading states are visible in the UI.

import type { CompraConDetalle, CompraLineaInput, DataApi, StockRowWithEdificios } from '../api.ts';
import { APP_VERSION } from '../../config/appVersion.ts';
import type {
  Articulo,
  Bitacora,
  Compra,
  DetalleCompra,
  MovimientoStock,
  OrdenTrabajo,
  RepuestoOT,
  SalidaStock,
  StockRow,
  Usuario,
  Ventilacion,
} from '../types.ts';
import * as seed from './data.ts';
import { todayISO } from '../../utils/dates.ts';

const LATENCY_MS = 150;
const sleep = (ms = LATENCY_MS) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function nextId(rows: { id: number }[]): number {
  return rows.reduce((max, r) => Math.max(max, r.id), 0) + 1;
}

const nowIso = () => new Date().toISOString();
const todayIso = todayISO; // single source of truth — local calendar day (utils/dates.ts)

// Estados en los que una OT ya está cerrada/anulada. Se usa para NO volver a volcar los
// repuestos al histórico de salidas si cerrar()/finalizar() se llaman sobre una OT que ya
// estaba cerrada (idempotencia — ver registrarSalidasDeRepuestos).
const ESTADOS_OT_CERRADA = new Set(['Cerrada', 'Cerrada V', 'Cerrada F', 'Anulada']);

function addDaysIso(dateIso: string, days: number): string {
  const d = new Date(`${dateIso.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function sumLineas(lineas: CompraLineaInput[]) {
  return {
    cantidad_total: lineas.reduce((sum, l) => sum + l.cantidad, 0),
    monto_total: lineas.reduce((sum, l) => sum + l.cantidad * l.costo_unitario, 0),
  };
}

export function createMockAdapter(): DataApi {
  // Deep-cloned mutable state, isolated per adapter instance — never touches the seed module.
  const db = {
    usuarios: structuredClone(seed.usuarios),
    edificios: structuredClone(seed.edificios),
    articulos: structuredClone(seed.articulos),
    unidades: structuredClone(seed.unidades),
    frecuencias: structuredClone(seed.frecuencias),
    perfilesPermisos: structuredClone(seed.perfilesPermisos),
    emailsNotificacion: structuredClone(seed.emailsNotificacion),
    ordenesTrabajo: structuredClone(seed.ordenesTrabajo),
    bitacoras: structuredClone(seed.bitacoras),
    fotosBitacora: structuredClone(seed.fotosBitacora),
    repuestosOT: structuredClone(seed.repuestosOT),
    stock: structuredClone(seed.stock),
    stockEdificios: structuredClone(seed.stockEdificios),
    movimientosStock: structuredClone(seed.movimientosStock),
    salidasStock: structuredClone(seed.salidasStock),
    compras: structuredClone(seed.compras),
    detalleCompras: structuredClone(seed.detalleCompras),
    aprobaciones: structuredClone(seed.aprobaciones),
    ventilaciones: structuredClone(seed.ventilaciones),
    documentos: structuredClone(seed.documentos),
    credenciales: structuredClone(seed.credenciales),
  };

  const nombreArticulo = (id: number | null) => db.articulos.find((a) => a.id === id)?.nombre ?? null;
  // PA stores ConcatArt_* = Concat_AR = `${codigo} - ${nombre}` (distinct from the bare-name Articulo_* field).
  const concatArticulo = (id: number | null) => {
    const a = db.articulos.find((a) => a.id === id);
    return a ? (a.codigo ? `${a.codigo} - ${a.nombre}` : a.nombre) : null;
  };
  const nombreEdificio = (id: number | null) => db.edificios.find((e) => e.id === id)?.nombre ?? null;

  function withEdificios(row: StockRow): StockRowWithEdificios {
    return { ...row, edificio_ids: db.stockEdificios.filter((se) => se.stock_id === row.id).map((se) => se.edificio_id) };
  }

  // Buildings that share a stock pool. PA merged paired buildings (grupo_stock: Hollywood↔Dorrego,
  // Hub↔Nuñez, Admin↔Admin 2) into ONE shared stock pool; a null grupo_stock is its own standalone pool.
  function edificiosDelPool(edificio_id: number): number[] {
    const e = db.edificios.find((x) => x.id === edificio_id);
    if (!e || e.grupo_stock == null) return [edificio_id];
    return db.edificios.filter((x) => x.grupo_stock === e.grupo_stock).map((x) => x.id);
  }

  // Pool-aware: resolves the stock row for the whole pool the building belongs to, so paired buildings
  // draw from / credit the same row (agregar/salida/recibir/asignarRepuesto all route through here).
  function stockRowFor(articulo_id: number, edificio_id: number): StockRow | undefined {
    const pool = edificiosDelPool(edificio_id);
    return db.stock.find(
      (s) => s.articulo_id === articulo_id && db.stockEdificios.some((se) => se.stock_id === s.id && pool.includes(se.edificio_id)),
    );
  }

  /** Every stock mutation writes one of these — append-only audit trail (CLAUDE.md domain rule). */
  function registrarMovimiento(input: Omit<MovimientoStock, 'id'>): MovimientoStock {
    const row: MovimientoStock = { id: nextId(db.movimientosStock), ...input };
    db.movimientosStock.push(row);
    return row;
  }

  // NUEVO (no existe en Power Apps): al cerrar/finalizar una OT, cada repuesto consumido
  // queda registrado en el histórico de salidas (salidas_stock). Es record-only: el stock
  // YA se descontó al asignar el repuesto (asignarRepuesto), así que acá NO se vuelve a tocar.
  // stock_id = null a propósito → estas salidas NO son editables ni devolvibles
  // (editarSalida/confirmarDevolucion rechazan un stock_id null), que es lo correcto: el
  // débito de stock ocurrió una sola vez.
  function registrarSalidasDeRepuestos(ot: OrdenTrabajo): void {
    for (const rep of db.repuestosOT) {
      if (rep.orden_trabajo_id !== ot.id || rep.status !== 'Activo') continue;
      db.salidasStock.push({
        id: nextId(db.salidasStock),
        articulo_id: rep.articulo_id,
        stock_id: null,
        edificio_destino_id: null,
        concat_articulo: rep.repuesto,
        tecnico_id: ot.tecnico_id,
        tipo: 'CONSUMIBLE',
        fecha_salida: todayIso(),
        fecha_reingreso: null,
        uso: ot.id_univoco,
        centro_de_costo: null,
        cantidad: rep.cantidad,
        usuario_id: rep.usuario_id,
        fecha: nowIso(),
        version_app: APP_VERSION,
      });
    }
  }

  function detalleActivo(compra_id: number) {
    return db.detalleCompras.filter((d) => d.compra_id === compra_id && d.status === 'Activo');
  }

  function compraConDetalle(compra: Compra): CompraConDetalle {
    return { ...compra, detalle: db.detalleCompras.filter((d) => d.compra_id === compra.id).map((d) => ({ ...d })) };
  }

  function insertarLineas(compra_id: number, articuloDefault: Articulo | undefined, lineas: CompraLineaInput[]) {
    for (const linea of lineas) {
      const art = db.articulos.find((a) => a.id === linea.articulo_id) ?? articuloDefault;
      const row: DetalleCompra = {
        id: nextId(db.detalleCompras),
        compra_id,
        id_univoco: `(DTC)-${String(nextId(db.detalleCompras)).padStart(3, '0')}`,
        articulo_id: linea.articulo_id,
        articulo: art?.nombre ?? null,
        edificio_id: linea.edificio_id,
        edificio: nombreEdificio(linea.edificio_id),
        cantidad: linea.cantidad,
        recibido: null,
        costo_unitario: linea.costo_unitario,
        cant_min: art?.corte ?? null,
        costo_total: linea.cantidad * linea.costo_unitario,
        status: 'Activo',
        usuario_id: null,
        fecha: nowIso(),
        version_app: APP_VERSION,
      };
      db.detalleCompras.push(row);
    }
  }

  function reemplazarLineas(compra_id: number, lineas: CompraLineaInput[]) {
    detalleActivo(compra_id).forEach((d) => (d.status = 'Inactivo'));
    insertarLineas(compra_id, undefined, lineas);
  }

  const api: DataApi = {
    auth: {
      async login(usuario, password) {
        await sleep();
        const usr = db.usuarios.find((u) => u.usuario_app === usuario && u.status === 'ALTA');
        if (!usr || db.credenciales[usuario] !== password) throw new Error('Usuario o contraseña incorrectos.');
        return structuredClone(usr);
      },
      async demoUsers() {
        await sleep(0);
        return db.usuarios
          .filter((u) => u.status === 'ALTA')
          .map((u) => ({
            usuario_app: u.usuario_app,
            nombre: `${u.nombre} ${u.apellido}`,
            perfil: u.perfil,
            app: u.perfil === 'Tecnico' ? ('Mantenimiento' as const) : ('Desktop' as const),
            password: db.credenciales[u.usuario_app] ?? '1234',
          }));
      },
    },

    usuarios: {
      async list() {
        await sleep();
        return structuredClone(db.usuarios);
      },
      async get(id) {
        await sleep();
        return structuredClone(db.usuarios.find((u) => u.id === id) ?? null);
      },
      async passwordSeed(id) {
        await sleep();
        return db.usuarios.find((u) => u.id === id)?.password_seed ?? null;
      },
      async crear(input, password) {
        await sleep();
        const row: Usuario = { id: nextId(db.usuarios), created_at: nowIso(), updated_at: nowIso(), ...input };
        db.usuarios.push(row);
        // Mock sin auth real: guardamos la credencial en memoria (equivale a provisionar auth.users).
        db.credenciales[row.usuario_app] = password || '1234';
        return structuredClone(row);
      },
      async actualizar(id, patch, password) {
        await sleep();
        const row = db.usuarios.find((u) => u.id === id);
        if (!row) throw new Error(`Usuario ${id} no encontrado.`);
        Object.assign(row, patch, { updated_at: nowIso() });
        if (password) db.credenciales[row.usuario_app] = password;
        return structuredClone(row);
      },
      async eliminar(id) {
        await sleep();
        const row = db.usuarios.find((u) => u.id === id);
        if (row) row.status = 'BAJA';
      },
    },

    edificios: {
      async list() {
        await sleep();
        return structuredClone(db.edificios);
      },
    },

    articulos: {
      async list() {
        await sleep();
        return structuredClone(db.articulos);
      },
      async crear(input) {
        await sleep();
        const row: Articulo = { id: nextId(db.articulos), created_at: nowIso(), updated_at: nowIso(), ...input };
        db.articulos.push(row);
        return structuredClone(row);
      },
      async actualizar(id, patch) {
        await sleep();
        const row = db.articulos.find((a) => a.id === id);
        if (!row) throw new Error(`Articulo ${id} no encontrado.`);
        Object.assign(row, patch, { updated_at: nowIso() });
        // Match articulos_actualizar RPC + PA: cascade price/corte to active stock rows,
        // and Status_AR -> Status_ST to every stock row of the article.
        for (const s of db.stock) {
          if (s.articulo_id !== id) continue;
          if (s.status === 'Activo') {
            s.precio_unitario = row.precio_unitario;
            s.condicion_corte = row.corte;
          }
          if (patch.status) s.status = patch.status;
        }
        return structuredClone(row);
      },
    },

    unidades: {
      async list() {
        await sleep();
        return structuredClone(db.unidades);
      },
    },

    frecuencias: {
      async list() {
        await sleep();
        return structuredClone(db.frecuencias);
      },
    },

    emailsNotificacion: {
      async list() {
        await sleep();
        return structuredClone(db.emailsNotificacion);
      },
      // Mock/dev must NEVER send real email — log and move on.
      async enviar(to, subject) {
        await sleep();
        console.warn('[emails] mock adapter — not sending', { to, subject });
      },
    },

    perfilesPermisos: {
      async list() {
        await sleep();
        return structuredClone(db.perfilesPermisos);
      },
    },

    stock: {
      async list() {
        await sleep();
        // PA reads stock as Filter('08.Stock', Status_ST = "Activo") — deactivated rows never appear.
        return db.stock.filter((s) => s.status === 'Activo').map(withEdificios);
      },

      async agregar({ articulo_id, edificio_id, cantidad, precio_unitario, usuario_id }) {
        await sleep();
        let row = stockRowFor(articulo_id, edificio_id);
        const cant_anterior = row?.cantidad ?? 0;
        if (row) {
          row.cantidad += cantidad;
          row.precio_unitario = precio_unitario;
        } else {
          row = {
            id: nextId(db.stock),
            id_univoco: `(STK)-${String(nextId(db.stock)).padStart(3, '0')}`,
            articulo_id,
            cantidad,
            precio_unitario,
            condicion_corte: db.articulos.find((a) => a.id === articulo_id)?.corte ?? 0,
            status: 'Activo',
            usuario_id,
            fecha: nowIso(),
            ultima_mod: null,
            desde: 'Desktop',
            version_app: APP_VERSION,
          };
          db.stock.push(row);
          db.stockEdificios.push({ stock_id: row.id, edificio_id });
        }
        // Screen_Stock behavior: Agregar/Editar Stock keeps the article master price in sync.
        const articulo = db.articulos.find((a) => a.id === articulo_id);
        if (articulo) articulo.precio_unitario = precio_unitario;
        registrarMovimiento({
          articulo_id,
          articulo_raw: String(articulo_id),
          concat_articulo: concatArticulo(articulo_id),
          articulo: nombreArticulo(articulo_id),
          cant_anterior,
          cant_posterior: row.cantidad,
          costo_anterior: null,
          costo_posterior: precio_unitario,
          stock_min_anterior: null,
          stock_min_posterior: row.condicion_corte,
          edificio_id,
          edificio_raw: null,
          edificio: nombreEdificio(edificio_id),
          edificio_traslado: null,
          desde: 'Desktop - Stock',
          tipo_movimiento: cant_anterior === 0 ? 'Nuevo' : 'Editado',
          cantidad,
          usuario_id,
          fecha: nowIso(),
          version_app: APP_VERSION,
        });
        return withEdificios(row);
      },

      async salida({ stock_id, edificio_id, tipo, cantidad, tecnico_id, uso, centro_de_costo, usuario_id, edificio_destino_id, fecha_salida }) {
        await sleep();
        const row = db.stock.find((s) => s.id === stock_id);
        if (!row) throw new Error(`Stock ${stock_id} no encontrado.`);
        if (row.cantidad < cantidad) throw new Error('Cantidad insuficiente.');
        const cant_anterior = row.cantidad;
        row.cantidad -= cantidad;
        registrarMovimiento({
          articulo_id: row.articulo_id,
          articulo_raw: String(row.articulo_id),
          concat_articulo: concatArticulo(row.articulo_id),
          articulo: nombreArticulo(row.articulo_id),
          cant_anterior,
          cant_posterior: row.cantidad,
          costo_anterior: row.precio_unitario,
          costo_posterior: row.precio_unitario,
          stock_min_anterior: row.condicion_corte,
          stock_min_posterior: row.condicion_corte,
          edificio_id,
          edificio_raw: null,
          edificio: nombreEdificio(edificio_id),
          edificio_traslado: tipo === 'TRASLADO' ? nombreEdificio(edificio_destino_id ?? null) : null,
          desde: 'Desktop - Salida Stock',
          tipo_movimiento: tipo,
          cantidad,
          usuario_id,
          fecha: nowIso(),
          version_app: APP_VERSION,
        });
        if (tipo === 'TRASLADO') {
          if (!edificio_destino_id) throw new Error('TRASLADO requiere edificio_destino_id.');
          let destino = stockRowFor(row.articulo_id, edificio_destino_id);
          if (destino) {
            destino.cantidad += cantidad;
          } else {
            destino = { ...structuredClone(row), id: nextId(db.stock), cantidad };
            db.stock.push(destino);
            db.stockEdificios.push({ stock_id: destino.id, edificio_id: edificio_destino_id });
          }
        }
        const salidaRow: SalidaStock = {
          id: nextId(db.salidasStock),
          articulo_id: row.articulo_id,
          stock_id: row.id, // the row actually debited — credit target for edit/devolución
          edificio_destino_id: tipo === 'TRASLADO' ? (edificio_destino_id ?? null) : null, // credited row, for edit rebalance
          concat_articulo: concatArticulo(row.articulo_id),
          tecnico_id,
          tipo,
          fecha_salida: fecha_salida ?? todayIso(),
          fecha_reingreso: null,
          uso,
          centro_de_costo,
          cantidad,
          usuario_id,
          fecha: nowIso(),
          version_app: APP_VERSION,
        };
        db.salidasStock.push(salidaRow);
        return structuredClone(salidaRow);
      },

      async editar({ stock_id, cantidad, precio_unitario, condicion_corte, usuario_id }) {
        await sleep();
        const row = db.stock.find((s) => s.id === stock_id);
        if (!row) throw new Error(`Stock ${stock_id} no encontrado.`);
        const cant_anterior = row.cantidad;
        const costo_anterior = row.precio_unitario;
        const stock_min_anterior = row.condicion_corte;
        row.cantidad = cantidad;
        row.precio_unitario = precio_unitario;
        row.condicion_corte = condicion_corte;
        // Screen_Stock parity: Editar Stock keeps the article master price in sync (like Agregar).
        const artEdit = db.articulos.find((a) => a.id === row.articulo_id);
        if (artEdit) artEdit.precio_unitario = precio_unitario;
        const edificio_id = db.stockEdificios.find((se) => se.stock_id === row.id)?.edificio_id ?? null;
        registrarMovimiento({
          articulo_id: row.articulo_id,
          articulo_raw: String(row.articulo_id),
          concat_articulo: concatArticulo(row.articulo_id),
          articulo: nombreArticulo(row.articulo_id),
          cant_anterior,
          cant_posterior: cantidad,
          costo_anterior,
          costo_posterior: precio_unitario,
          stock_min_anterior,
          stock_min_posterior: condicion_corte,
          edificio_id,
          edificio_raw: null,
          edificio: nombreEdificio(edificio_id),
          edificio_traslado: null,
          desde: 'Desktop - Stock',
          tipo_movimiento: 'Editado',
          cantidad,
          usuario_id,
          fecha: nowIso(),
          version_app: APP_VERSION,
        });
        return withEdificios(row);
      },

      async editarSalida({ salida_id, cantidad, usuario_id }) {
        await sleep();
        const salida = db.salidasStock.find((s) => s.id === salida_id);
        if (!salida) throw new Error(`Salida ${salida_id} no encontrada.`);
        if (salida.fecha_reingreso) throw new Error('La salida ya fue devuelta.');
        // Registro histórico sin stock de origen (stock_id null, p. ej. salidas migradas de SharePoint o
        // consumos-registro de OT): corregimos SOLO el dato de la fila, sin reajustar stock ni auditar. No hay
        // estante contra el cual reconciliar y no queremos mover el inventario de HOY por un dato viejo.
        if (salida.stock_id == null) {
          salida.cantidad = cantidad;
          return structuredClone(salida);
        }
        // Credit target = the row actually debited. Never guess by centro_de_costo (free text).
        const stockRow = db.stock.find((s) => s.id === salida.stock_id);
        if (!stockRow) throw new Error('La salida no tiene stock de origen registrado (registro legacy) — no se puede reajustar.');
        const edificio = db.edificios.find((e) => db.stockEdificios.some((se) => se.stock_id === stockRow.id && se.edificio_id === e.id)) ?? null;
        const delta = salida.cantidad - cantidad; // positive delta returns stock to the shelf
        if (delta < 0 && stockRow.cantidad < -delta) throw new Error('Cantidad insuficiente.');
        // TRASLADO parity: the destination building was credited at salida time — resolve + validate it
        // BEFORE mutating anything, so both sides rebalance by the inverse delta or neither does.
        const destino = salida.tipo === 'TRASLADO' && salida.edificio_destino_id != null
          ? stockRowFor(salida.articulo_id ?? -1, salida.edificio_destino_id)
          : undefined;
        if (destino && delta > 0 && destino.cantidad < delta) {
          throw new Error('El edificio destino ya no tiene el stock trasladado — no se puede reducir la cantidad.');
        }
        const cant_anterior = stockRow.cantidad;
        stockRow.cantidad += delta;
        if (destino) destino.cantidad -= delta; // rebalance the destination by the inverse delta
        salida.cantidad = cantidad;
        registrarMovimiento({
          articulo_id: salida.articulo_id,
          articulo_raw: String(salida.articulo_id),
          concat_articulo: concatArticulo(salida.articulo_id),
          articulo: nombreArticulo(salida.articulo_id),
          cant_anterior,
          cant_posterior: stockRow.cantidad,
          costo_anterior: stockRow.precio_unitario,
          costo_posterior: stockRow.precio_unitario,
          stock_min_anterior: stockRow.condicion_corte,
          stock_min_posterior: stockRow.condicion_corte,
          edificio_id: edificio?.id ?? null,
          edificio_raw: null,
          edificio: edificio?.nombre ?? null,
          edificio_traslado: null,
          desde: 'Desktop - Salida Stock',
          tipo_movimiento: `${salida.tipo} - EDIT CANT`,
          cantidad,
          usuario_id,
          fecha: nowIso(),
          version_app: APP_VERSION,
        });
        return structuredClone(salida);
      },

      async confirmarDevolucion({ salida_id, usuario_id }) {
        await sleep();
        const salida = db.salidasStock.find((s) => s.id === salida_id);
        if (!salida) throw new Error(`Salida ${salida_id} no encontrada.`);
        if (salida.tipo !== 'DEVOLUCION' || salida.fecha_reingreso) throw new Error('La salida no está pendiente de devolución.');
        // Credit target = the row actually debited. Never guess by centro_de_costo (free text).
        const stockRow = salida.stock_id != null ? db.stock.find((s) => s.id === salida.stock_id) : undefined;
        if (!stockRow) throw new Error('La salida no tiene stock de origen registrado (registro legacy) — no se puede devolver.');
        const edificio = db.edificios.find((e) => db.stockEdificios.some((se) => se.stock_id === stockRow.id && se.edificio_id === e.id)) ?? null;
        const cant_anterior = stockRow.cantidad;
        stockRow.cantidad += salida.cantidad;
        salida.fecha_reingreso = todayIso();
        salida.tipo = 'DEVUELTO';
        // Audit row on return — deliberately added: the PA flow had this Patch commented out.
        registrarMovimiento({
          articulo_id: salida.articulo_id,
          articulo_raw: String(salida.articulo_id),
          concat_articulo: concatArticulo(salida.articulo_id),
          articulo: nombreArticulo(salida.articulo_id),
          cant_anterior,
          cant_posterior: stockRow.cantidad,
          costo_anterior: stockRow.precio_unitario,
          costo_posterior: stockRow.precio_unitario,
          stock_min_anterior: stockRow.condicion_corte,
          stock_min_posterior: stockRow.condicion_corte,
          edificio_id: edificio?.id ?? null,
          edificio_raw: null,
          edificio: edificio?.nombre ?? null,
          edificio_traslado: null,
          desde: 'Desktop - Salida Stock',
          tipo_movimiento: 'DEVOLUCION - REINGRESO',
          cantidad: salida.cantidad,
          usuario_id,
          fecha: nowIso(),
          version_app: APP_VERSION,
        });
        return structuredClone(salida);
      },

      async movimientos() {
        await sleep();
        return structuredClone(db.movimientosStock);
      },
      async salidas() {
        await sleep();
        return structuredClone(db.salidasStock);
      },
    },

    compras: {
      async list() {
        await sleep();
        return structuredClone(db.compras);
      },
      async get(id) {
        await sleep();
        const row = db.compras.find((c) => c.id === id);
        return row ? compraConDetalle(row) : null;
      },
      async crear(input, lineas) {
        await sleep();
        const { cantidad_total, monto_total } = sumLineas(lineas);
        const id = nextId(db.compras);
        const row: Compra = {
          ...input,
          id,
          created_at: nowIso(),
          id_compra: `(BUY)-${String(id).padStart(3, '0')}${todayIso().replace(/-/g, '')}`,
          cantidad_total,
          monto_total,
        };
        db.compras.push(row);
        insertarLineas(row.id, undefined, lineas);
        return compraConDetalle(row);
      },
      async actualizar(id, patch, lineas) {
        await sleep();
        const row = db.compras.find((c) => c.id === id);
        if (!row) throw new Error(`Compra ${id} no encontrada.`);
        Object.assign(row, patch);
        if (lineas) {
          reemplazarLineas(id, lineas);
          const totales = sumLineas(lineas);
          row.cantidad_total = totales.cantidad_total;
          row.monto_total = totales.monto_total;
        }
        return compraConDetalle(row);
      },
      async enviarAprobacion(id, usuario_gen_id) {
        await sleep();
        const row = db.compras.find((c) => c.id === id);
        if (!row) throw new Error(`Compra ${id} no encontrada.`);
        row.status = 'Aprobacion';
        const aprobacion = {
          id: nextId(db.aprobaciones),
          compra_id: row.id,
          status: 'Pendiente' as const,
          fecha: todayIso(),
          urgencia: row.urgencia,
          tecnico: row.usuario_compra, // PA Tecnico_AP = the requester (UsuarioCompra_C)
          obs_compra: row.observacion,
          fecha_aprobada: null,
          obs_rechazo: null,
          user_gen_id: usuario_gen_id, // PA UserGen_AP = whoever submits it for approval, not the requester
          user_aprob_id: null,
          cantidad: row.cantidad_total,
          monto: row.monto_total,
          sector: null,
          version_app: APP_VERSION,
          hora: new Date().toISOString().slice(11, 16),
        };
        db.aprobaciones.push(aprobacion);
        return structuredClone(aprobacion);
      },
      async recibir(id, lineas, obs_recibir) {
        await sleep();
        const row = db.compras.find((c) => c.id === id);
        if (!row) throw new Error(`Compra ${id} no encontrada.`);
        row.status = 'Recibida';
        row.obs_recibir = obs_recibir;
        for (const { detalle_id, recibido } of lineas) {
          const linea = db.detalleCompras.find((d) => d.id === detalle_id);
          if (!linea) continue;
          linea.recibido = recibido;
          linea.costo_total = (linea.costo_unitario ?? 0) * recibido; // PA: CostoTotal_DC = CostoUnitario_DC * recibido
          if (linea.articulo_id && linea.edificio_id && recibido > 0) {
            let stockRow = stockRowFor(linea.articulo_id, linea.edificio_id);
            const cant_anterior = stockRow?.cantidad ?? 0;
            if (stockRow) {
              stockRow.cantidad += recibido;
            } else {
              stockRow = {
                id: nextId(db.stock),
                id_univoco: `(STK)-${String(nextId(db.stock)).padStart(3, '0')}`,
                articulo_id: linea.articulo_id,
                cantidad: recibido,
                precio_unitario: linea.costo_unitario,
                condicion_corte: linea.cant_min,
                status: 'Activo',
                usuario_id: row.usuario_id,
                fecha: nowIso(),
                ultima_mod: null,
                desde: 'Desktop',
                version_app: APP_VERSION,
              };
              db.stock.push(stockRow);
              db.stockEdificios.push({ stock_id: stockRow.id, edificio_id: linea.edificio_id });
            }
            registrarMovimiento({
              articulo_id: linea.articulo_id,
              articulo_raw: String(linea.articulo_id),
              concat_articulo: linea.articulo,
              articulo: linea.articulo,
              cant_anterior,
              cant_posterior: stockRow.cantidad,
              costo_anterior: null,
              costo_posterior: linea.costo_unitario,
              stock_min_anterior: null,
              stock_min_posterior: stockRow.condicion_corte,
              edificio_id: linea.edificio_id,
              edificio_raw: null,
              edificio: linea.edificio,
              edificio_traslado: null,
              desde: 'Desktop - Recibir Compra',
              tipo_movimiento: cant_anterior === 0 ? 'Nuevo' : 'Existente',
              cantidad: recibido,
              usuario_id: row.usuario_id,
              fecha: nowIso(),
              version_app: APP_VERSION,
            });
          }
        }
        const aprobacion = db.aprobaciones.find((a) => a.compra_id === id);
        if (aprobacion) aprobacion.status = 'Recibida';
        return compraConDetalle(row);
      },
      async anular(id) {
        await sleep();
        const row = db.compras.find((c) => c.id === id);
        if (!row) throw new Error(`Compra ${id} no encontrada.`);
        row.status = 'Anulada';
        detalleActivo(id).forEach((d) => (d.status = 'Anulado'));
        return structuredClone(row);
      },
    },

    aprobaciones: {
      async list() {
        await sleep();
        return structuredClone(db.aprobaciones);
      },
      async aprobar(id, user_aprob_id) {
        await sleep();
        const row = db.aprobaciones.find((a) => a.id === id);
        if (!row) throw new Error(`Aprobacion ${id} no encontrada.`);
        row.status = 'Aprobada';
        row.fecha_aprobada = todayIso();
        row.user_aprob_id = user_aprob_id;
        const compraRow = db.compras.find((c) => c.id === row.compra_id);
        if (compraRow) compraRow.status = 'Aprobada';
        return structuredClone(row);
      },
      async rechazar(id, motivo, user_aprob_id) {
        await sleep();
        const row = db.aprobaciones.find((a) => a.id === id);
        if (!row) throw new Error(`Aprobacion ${id} no encontrada.`);
        row.status = 'Rechazada';
        row.obs_rechazo = motivo;
        row.user_aprob_id = user_aprob_id;
        const compraRow = db.compras.find((c) => c.id === row.compra_id);
        if (compraRow) {
          compraRow.status = 'Rechazada';
          detalleActivo(compraRow.id).forEach((d) => (d.status = 'Inactivo'));
        }
        return structuredClone(row);
      },
      async editar(id, lineas, header) {
        await sleep();
        const row = db.aprobaciones.find((a) => a.id === id);
        if (!row) throw new Error(`Aprobacion ${id} no encontrada.`);
        reemplazarLineas(row.compra_id, lineas);
        const totales = sumLineas(lineas);
        row.cantidad = totales.cantidad_total;
        row.monto = totales.monto_total;
        const compraRow = db.compras.find((c) => c.id === row.compra_id);
        if (compraRow) {
          compraRow.cantidad_total = totales.cantidad_total;
          compraRow.monto_total = totales.monto_total;
          if (header) Object.assign(compraRow, header);
        }
        if (header?.urgencia) row.urgencia = header.urgencia;
        return structuredClone(row);
      },
    },

    ots: {
      async list() {
        await sleep();
        return structuredClone(db.ordenesTrabajo);
      },
      async listResumen() {
        await sleep();
        return structuredClone(db.ordenesTrabajo); // a full OrdenTrabajo is structurally an OtResumen
      },
      async get(id) {
        await sleep();
        return structuredClone(db.ordenesTrabajo.find((o) => o.id === id) ?? null);
      },
      async crear(input) {
        await sleep();
        const id = nextId(db.ordenesTrabajo);
        const row: OrdenTrabajo = {
          ...input,
          id,
          id_univoco: `(OT)-TR-${String(id).padStart(3, '0')}${todayIso().replace(/-/g, '')}${new Date().toISOString().slice(11, 19).replace(/:/g, '')}`,
          created_at: nowIso(),
        };
        db.ordenesTrabajo.push(row);
        return structuredClone(row);
      },
      async actualizar(id, patch) {
        await sleep();
        const row = db.ordenesTrabajo.find((o) => o.id === id);
        if (!row) throw new Error(`Orden de trabajo ${id} no encontrada.`);
        Object.assign(row, patch);
        return structuredClone(row);
      },
      async anular(id) {
        await sleep();
        const row = db.ordenesTrabajo.find((o) => o.id === id);
        if (!row) throw new Error(`Orden de trabajo ${id} no encontrada.`);
        row.status = 'Anulada';
        return structuredClone(row);
      },
      async cerrar(id, tipo, opts) {
        await sleep();
        const row = db.ordenesTrabajo.find((o) => o.id === id);
        if (!row) throw new Error(`Orden de trabajo ${id} no encontrada.`);
        const yaCerrada = ESTADOS_OT_CERRADA.has(row.status);
        row.status = tipo;
        row.fecha_cierre = opts?.fecha_cierre ?? todayIso();
        if (opts?.obs_cierre !== undefined) row.obs_cierre = opts.obs_cierre;
        if (!yaCerrada) registrarSalidasDeRepuestos(row);
        return structuredClone(row);
      },
      async finalizar(id, tecnico_id) {
        await sleep();
        const row = db.ordenesTrabajo.find((o) => o.id === id);
        if (!row) throw new Error(`Orden de trabajo ${id} no encontrada.`);
        const yaCerrada = ESTADOS_OT_CERRADA.has(row.status);
        row.status = 'Cerrada';
        row.fecha_cierre = todayIso();
        if (tecnico_id != null) row.tecnico_id = tecnico_id; // PA mobile close stamps Tecnico_IN = closing tech
        if (!yaCerrada) registrarSalidasDeRepuestos(row);
        return structuredClone(row);
      },
      async replicar(id) {
        await sleep();
        const original = db.ordenesTrabajo.find((o) => o.id === id);
        if (!original) throw new Error(`Orden de trabajo ${id} no encontrada.`);
        const newId = nextId(db.ordenesTrabajo);
        const row: OrdenTrabajo = {
          ...original,
          id: newId,
          id_univoco: `(OT)-TR-${String(newId).padStart(3, '0')}${todayIso().replace(/-/g, '')}${new Date().toISOString().slice(11, 19).replace(/:/g, '')}`,
          status: 'Pendiente',
          orden_revision_id: original.id,
          // PA replicar builds from Defaults(): re-stamp FechaInicio_OT=Today(), leave Asignador + closure notes blank.
          fecha_inicio: todayIso(),
          fecha_cierre: null,
          fecha_asignada: null,
          tecnico_id: null,
          asignador_id: null,
          obs_resuelto: null,
          obs_asignacion: null,
          obs_cierre: null,
          created_at: nowIso(),
        };
        db.ordenesTrabajo.push(row);
        return structuredClone(row);
      },

      bitacoras: {
        async list(orden_trabajo_id) {
          await sleep();
          return structuredClone(db.bitacoras.filter((b) => b.orden_trabajo_id === orden_trabajo_id));
        },
        async crear({ orden_trabajo_id, descripcion, usuario_id, foto_path }) {
          await sleep();
          const id = nextId(db.bitacoras);
          const row: Bitacora = {
            id,
            orden_trabajo_id,
            id_univoco_bitacora: `BC-${String(id).padStart(4, '0')}${todayIso().replace(/-/g, '')}${new Date().toISOString().slice(11, 19).replace(/:/g, '')}`,
            descripcion,
            fecha: nowIso(),
            usuario_id,
            version_app: APP_VERSION,
          };
          db.bitacoras.push(row);
          if (foto_path) {
            db.fotosBitacora.push({ id: nextId(db.fotosBitacora), orden_trabajo_id, bitacora_id: id, foto_path, created_at: nowIso() });
          }
          return structuredClone(row);
        },
        async fotos(orden_trabajo_id) {
          await sleep();
          return structuredClone(db.fotosBitacora.filter((f) => f.orden_trabajo_id === orden_trabajo_id));
        },
      },

      repuestos: {
        async list(orden_trabajo_id) {
          await sleep();
          return structuredClone(db.repuestosOT.filter((r) => r.orden_trabajo_id === orden_trabajo_id && r.status === 'Activo'));
        },
        async listAll() {
          await sleep();
          return structuredClone(db.repuestosOT.filter((r) => r.status === 'Activo'));
        },
        async asignarRepuesto({ orden_trabajo_id, articulo_id, edificio_id, cantidad, usuario_id }) {
          await sleep();
          const stockRow = stockRowFor(articulo_id, edificio_id);
          if (!stockRow || stockRow.cantidad < cantidad) throw new Error('Cantidad insuficiente.');
          const cant_anterior = stockRow.cantidad;
          stockRow.cantidad -= cantidad;
          const row: RepuestoOT = {
            id: nextId(db.repuestosOT),
            orden_trabajo_id,
            articulo_id,
            repuesto: nombreArticulo(articulo_id),
            cantidad,
            edificio: nombreEdificio(edificio_id),
            usuario_id,
            fecha: nowIso(),
            status: 'Activo',
            version_app: APP_VERSION,
          };
          db.repuestosOT.push(row);
          registrarMovimiento({
            articulo_id,
            articulo_raw: String(articulo_id),
            concat_articulo: concatArticulo(articulo_id),
            articulo: nombreArticulo(articulo_id),
            cant_anterior,
            cant_posterior: stockRow.cantidad,
            costo_anterior: stockRow.precio_unitario,
            costo_posterior: stockRow.precio_unitario,
            stock_min_anterior: stockRow.condicion_corte,
            stock_min_posterior: stockRow.condicion_corte,
            edificio_id,
            edificio_raw: null,
            edificio: nombreEdificio(edificio_id),
            edificio_traslado: null,
            desde: 'Mobile - OT',
            tipo_movimiento: 'Asignacion Repuesto',
            cantidad,
            usuario_id,
            fecha: nowIso(),
            version_app: APP_VERSION,
          });
          return structuredClone(row);
        },
        async quitar(id) {
          await sleep();
          const row = db.repuestosOT.find((r) => r.id === id);
          if (row) row.status = 'Inactivo';
        },
      },
    },

    ventilaciones: {
      async list() {
        await sleep();
        return structuredClone(db.ventilaciones);
      },
      async crear(input) {
        await sleep();
        const row: Ventilacion = { id: nextId(db.ventilaciones), ...input };
        db.ventilaciones.push(row);
        // PA parity: creating a schedule flags the unit as under ventilation control AND stores its
        // frequency (PA patched both Ventilacion_ABMUnid + Frecuencia_ABMUnid on '99.ABM_TipoUnidades').
        const unidad = db.unidades.find((u) => u.id === row.unidad_id);
        if (unidad) {
          unidad.requiere_ventilacion = true;
          if (row.frecuencia_dias != null) unidad.frecuencia_ventilacion_dias = row.frecuencia_dias;
        }
        return structuredClone(row);
      },
      async asignar({ id, tecnico_id, proxima_limpieza, frecuencia_dias }) {
        await sleep();
        const row = db.ventilaciones.find((v) => v.id === id);
        if (!row) throw new Error(`Ventilacion ${id} no encontrada.`);
        row.estado = 'Asignada';
        row.asignado_id = tecnico_id;
        row.proxima_limpieza = proxima_limpieza;
        row.fecha_asignado = nowIso();
        row.orden = 3;
        if (frecuencia_dias != null) {
          row.frecuencia_dias = frecuencia_dias;
          const unidad = db.unidades.find((u) => u.id === row.unidad_id);
          if (unidad) unidad.frecuencia_ventilacion_dias = frecuencia_dias;
        }
        return structuredClone(row);
      },
      async programar(id, fecha_programada) {
        await sleep();
        const row = db.ventilaciones.find((v) => v.id === id);
        if (!row) throw new Error(`Ventilacion ${id} no encontrada.`);
        row.fecha_programada = fecha_programada;
        row.estado = 'Programada';
        row.orden = 2;
        return structuredClone(row);
      },
      async finalizar({ id, obs_resuelto, usuario_id, foto_path }) {
        await sleep();
        const row = db.ventilaciones.find((v) => v.id === id);
        if (!row) throw new Error(`Ventilacion ${id} no encontrada.`);
        row.estado = 'Realizada';
        row.obs_resuelto = obs_resuelto;
        row.fecha_finalizacion = nowIso();
        row.version_resuelto = APP_VERSION;
        row.orden = 1;
        // KEY BUSINESS RULE (CLAUDE.md): closing a cycle atomically creates the next one.
        const frecuencia = row.frecuencia_dias ?? 90;
        const siguiente: Ventilacion = {
          id: nextId(db.ventilaciones),
          estado: 'Pendiente',
          unidad_id: row.unidad_id,
          direccion_edificio: row.direccion_edificio,
          edificio: row.edificio,
          habitacion: row.habitacion,
          frecuencia_dias: frecuencia,
          fecha_ultima: todayIso(),
          proxima_limpieza: addDaysIso(todayIso(), frecuencia),
          fecha_programada: null,
          obs_adelanto: null,
          obs_resuelto: null,
          asignado_id: null,
          fecha_asignado: null,
          version_asignado: null,
          fecha_finalizacion: null,
          version_resuelto: null,
          es_incidente: false,
          orden: 4,
        };
        db.ventilaciones.push(siguiente);
        void usuario_id; // mock has no per-user audit column on ventilaciones; kept for API symmetry with other domains
        // Igual que finalizar_ventilacion() en Postgres: la foto de cierre se guarda en la fila.
        if (foto_path) row.foto_path = foto_path;
        return { cerrada: structuredClone(row), siguiente: structuredClone(siguiente) };
      },
      async adelantar({ id, obs_adelanto }) {
        await sleep();
        const row = db.ventilaciones.find((v) => v.id === id);
        if (!row) throw new Error(`Ventilacion ${id} no encontrada.`);
        row.proxima_limpieza = todayIso();
        row.obs_adelanto = obs_adelanto;
        row.es_incidente = true;
        return structuredClone(row);
      },
      async eliminar(id) {
        await sleep();
        // Soft-delete like PA (Estado 'Eliminada') + release the unit for a new schedule.
        const row = db.ventilaciones.find((v) => v.id === id);
        if (!row) return;
        row.estado = 'Eliminada';
        const unidad = db.unidades.find((u) => u.id === row.unidad_id);
        if (unidad) unidad.requiere_ventilacion = false;
      },
    },

    documentos: {
      async list(filter) {
        await sleep();
        return structuredClone(
          db.documentos.filter(
            (d) =>
              (filter.orden_trabajo_id === undefined || d.orden_trabajo_id === filter.orden_trabajo_id) &&
              (filter.compra_id === undefined || d.compra_id === filter.compra_id),
          ),
        );
      },
      async crear(input) {
        await sleep();
        // Mock has no real bucket — record the metadata row only (the storage_path is where the
        // supabase adapter would have uploaded the bytes). Enough to exercise the list/attach flow.
        const owner = input.orden_trabajo_id ?? input.compra_id ?? 0;
        const doc = {
          id: nextId(db.documentos),
          nombre: input.nombre,
          storage_path: `${input.carpeta.toLowerCase()}/${owner}/${input.nombre}`,
          carpeta: input.carpeta,
          orden_trabajo_id: input.orden_trabajo_id ?? null,
          compra_id: input.compra_id ?? null,
          content_type: input.content_type ?? input.file.type ?? null,
          created_at: nowIso(),
        };
        db.documentos.push(doc);
        return structuredClone(doc);
      },
      async url(storage_path) {
        await sleep();
        // Mock has no real bucket — echo the fake path (won't render as an image, but keeps the flow intact).
        return storage_path;
      },
    },

    // No releases table in the mock: there is never a newer version to offer.
    appReleases: {
      async latest() {
        return null;
      },
    },

    // No live backend to push from — subscriptions are a no-op (manual reload only).
    realtime: {
      subscribe() {
        return () => {};
      },
    },
  };

  return api;
}
