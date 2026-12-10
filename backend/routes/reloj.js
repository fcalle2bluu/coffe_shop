// backend/routes/reloj.js
// Datos para la app "Café La Paz" del reloj Amazfit Bip 6.
//
// El reloj no tiene internet: pide los datos por Bluetooth a Bip Hub (celular), que
// se los pasa a la app CaféBridge, y esa es la que llama acá. Por eso todo sale en
// un JSON chico y con claves cortas: cada respuesta viaja por Bluetooth en pedazos
// de ~3,5 KB y el reloj la vuelve a pedir cada pocos segundos mientras está abierto.
//
// Solo lectura. CaféBridge inicia sesión con el usuario admin (POST /api/auth/login)
// y manda el token como cualquier pantalla del sistema; si la sesión vence, vuelve a
// iniciar sesión sola.
const express = require('express');
const router = express.Router();
const pool = require('../config/conexion');
const { soloAdmin } = require('../middleware/permisos');

router.use(soloAdmin);

const TZ = `'America/La_Paz'`;
const num = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;

// GET /api/reloj/resumen — las dos pantallas del reloj (ventas y mesas) en un solo pedido.
router.get('/resumen', async (req, res) => {
    try {
        const [ventas, semana, top, caja, mesas, libres] = await Promise.all([
            pool.query(`
                SELECT
                    COALESCE(SUM(total) FILTER (WHERE (fecha_venta AT TIME ZONE ${TZ})::date = (now() AT TIME ZONE ${TZ})::date), 0) AS hoy,
                    COALESCE(SUM(total), 0) AS mes
                FROM ventas
                WHERE (fecha_venta AT TIME ZONE ${TZ})::date >= date_trunc('month', now() AT TIME ZONE ${TZ})::date
            `),
            // Semana de domingo a sábado, igual que el gráfico del Panel de Control.
            pool.query(`
                SELECT EXTRACT(DOW FROM d.dia)::int AS dow, EXTRACT(DAY FROM d.dia)::int AS dia,
                       COALESCE(SUM(v.total), 0) AS total, COUNT(v.id)::int AS n
                FROM generate_series(
                        date_trunc('week', (now() AT TIME ZONE ${TZ})::date + 1)::date - 1,
                        date_trunc('week', (now() AT TIME ZONE ${TZ})::date + 1)::date + 5,
                        interval '1 day') AS d(dia)
                LEFT JOIN ventas v
                       ON (v.fecha_venta AT TIME ZONE ${TZ})::date = d.dia::date AND v.es_historica = FALSE
                GROUP BY d.dia ORDER BY d.dia
            `),
            pool.query(`
                SELECT p.nombre, SUM(dv.cantidad)::numeric AS cant, COALESCE(SUM(dv.subtotal), 0) AS total
                FROM detalle_ventas dv
                JOIN productos p ON p.id = dv.producto_id
                JOIN ventas v ON v.id = dv.venta_id
                WHERE (v.fecha_venta AT TIME ZONE ${TZ})::date = (now() AT TIME ZONE ${TZ})::date
                  AND v.es_historica = FALSE
                GROUP BY p.id, p.nombre
                ORDER BY total DESC, cant DESC
                LIMIT 5
            `),
            pool.query(`
                SELECT c.id, u.nombre,
                       TO_CHAR(c.fecha_apertura AT TIME ZONE ${TZ}, 'HH24:MI') AS hora,
                       (SELECT COALESCE(SUM(total), 0) FROM ventas WHERE caja_id = c.id) AS vendido
                FROM cajas c LEFT JOIN usuarios u ON u.id = c.usuario_id
                WHERE c.fecha_cierre IS NULL
                ORDER BY c.id ASC LIMIT 1
            `),
            // Mismo criterio que GET /api/comandas/mesas-estado: ocupada = comanda CREADA o ENTREGADA.
            pool.query(`
                SELECT m.numero, m.piso, c.id AS comanda_id, c.numero_comanda, c.total, c.estado_cocina,
                       EXTRACT(EPOCH FROM (now() - c.fecha_creacion))::int AS seg
                FROM comandas c
                JOIN mesas m ON m.numero = c.mesa AND m.activo = true
                WHERE c.estado IN ('CREADA', 'ENTREGADA')
                ORDER BY m.piso DESC,
                         COALESCE(NULLIF(regexp_replace(m.numero, '[^0-9]', '', 'g'), '')::int, 999999), m.numero
            `),
            pool.query(`SELECT COUNT(*)::int AS n FROM mesas WHERE activo = true`),
        ]);

        const sem = semana.rows.map(r => num(r.total));
        const conVentas = sem.filter(v => v > 0);
        const prom = conVentas.length ? conVentas.reduce((a, b) => a + b, 0) / conVentas.length : 0;
        const hoy = num(ventas.rows[0].hoy);
        const dow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/La_Paz' })).getDay();

        const ocupadas = mesas.rows.map(m => ({
            n: m.numero,
            p: m.piso,
            c: m.numero_comanda,
            m: num(m.total),
            s: m.seg,
            // P = pendiente en cocina, C = completada, R = rechazada
            k: (m.estado_cocina || 'P').charAt(0),
        }));
        const cajaRow = caja.rows[0];

        res.json({
            hoy,
            prom: num(prom),
            vs: prom > 0 ? Math.round((hoy / prom - 1) * 100) : 0,
            mes: num(ventas.rows[0].mes),
            sem,
            sn: semana.rows.map(r => r.n),
            sd: semana.rows.map(r => r.dia),
            dow,
            top: top.rows.map(t => [t.nombre, num(t.total), num(t.cant)]),
            caja: cajaRow
                ? { ab: 1, q: cajaRow.nombre || '', h: cajaRow.hora, v: num(cajaRow.vendido) }
                : { ab: 0 },
            coc: {
                p: ocupadas.filter(o => o.k === 'P').length,
                c: ocupadas.filter(o => o.k === 'C').length,
            },
            mesas: ocupadas,
            lib: Math.max(0, libres.rows[0].n - ocupadas.length),
        });
    } catch (error) {
        console.error('Error en /api/reloj/resumen:', error);
        res.status(500).json({ error: 'Error al armar el resumen del reloj' });
    }
});

// GET /api/reloj/mesa?n=4 — lo que pidió una mesa ocupada.
router.get('/mesa', async (req, res) => {
    try {
        const { rows } = await pool.query(`
            SELECT c.id, c.numero_comanda, c.total, c.estado_cocina, c.notas, u.nombre AS mesero,
                   EXTRACT(EPOCH FROM (now() - c.fecha_creacion))::int AS seg,
                   (SELECT json_agg(json_build_array(dc.cantidad, p.nombre, dc.subtotal) ORDER BY dc.id)
                    FROM detalle_comandas dc JOIN productos p ON p.id = dc.producto_id
                    WHERE dc.comanda_id = c.id) AS items
            FROM comandas c LEFT JOIN usuarios u ON u.id = c.usuario_id
            WHERE c.mesa = $1 AND c.estado IN ('CREADA', 'ENTREGADA')
            ORDER BY c.id DESC LIMIT 1
        `, [String(req.query.n || '')]);
        if (!rows.length) return res.json({ n: req.query.n, libre: 1 });
        const c = rows[0];
        res.json({
            n: req.query.n,
            c: c.numero_comanda,
            m: num(c.total),
            s: c.seg,
            k: (c.estado_cocina || 'P').charAt(0),
            q: c.mesero || '',
            nota: c.notas || '',
            it: (c.items || []).map(i => [num(i[0]), i[1], num(i[2])]),
        });
    } catch (error) {
        console.error('Error en /api/reloj/mesa:', error);
        res.status(500).json({ error: 'Error al leer la mesa' });
    }
});

// GET /api/reloj/eventos?desde=ID — aperturas y cierres de caja nuevos, para avisar en el reloj.
// Sin "desde" (primera vez) devuelve solo el último id, para no avisar cosas viejas.
const bs = (v) => 'Bs. ' + num(v).toFixed(2);

async function textoCierre(cajaId) {
    const { rows } = await pool.query(`
        SELECT c.saldo_inicial, c.saldo_final,
               TO_CHAR(c.fecha_apertura AT TIME ZONE ${TZ}, 'HH24:MI') AS desde,
               TO_CHAR(c.fecha_cierre AT TIME ZONE ${TZ}, 'HH24:MI') AS hasta,
               COALESCE(SUM(v.total), 0) AS total,
               COALESCE(SUM(v.total) FILTER (WHERE v.metodo_pago = 'EFECTIVO'), 0) AS efectivo,
               COALESCE(SUM(v.total) FILTER (WHERE v.metodo_pago IN ('QR', 'QR DIGITAL')), 0) AS qr,
               COALESCE(SUM(v.total) FILTER (WHERE v.metodo_pago NOT IN ('EFECTIVO', 'QR', 'QR DIGITAL')), 0) AS otros,
               (SELECT COALESCE(SUM(monto), 0) FROM gastos_caja WHERE caja_id = c.id) AS gastos
        FROM cajas c LEFT JOIN ventas v ON v.caja_id = c.id
        WHERE c.id = $1
        GROUP BY c.id
    `, [cajaId]);
    if (!rows.length) return '';
    const r = rows[0];
    const esperado = num(r.saldo_inicial) + num(r.efectivo) - num(r.gastos);
    const dif = num(r.saldo_final) - esperado;
    const lineas = [
        `Turno ${r.desde} a ${r.hasta}`,
        `Vendido: ${bs(r.total)}`,
        `Efectivo ${bs(r.efectivo)} · QR ${bs(r.qr)}` + (num(r.otros) ? ` · Otros ${bs(r.otros)}` : ''),
        `Gastos: ${bs(r.gastos)}`,
        `En caja: ${bs(r.saldo_final)} (esperado ${bs(esperado)})`,
    ];
    if (Math.abs(dif) >= 0.01) lineas.push(dif > 0 ? `Sobra ${bs(dif)}` : `FALTA ${bs(-dif)}`);
    return lineas.join('\n');
}

router.get('/eventos', async (req, res) => {
    try {
        const desde = parseInt(req.query.desde, 10);
        if (!Number.isFinite(desde)) {
            const { rows } = await pool.query(`SELECT COALESCE(MAX(id), 0) AS id FROM bitacora`);
            return res.json({ ult: Number(rows[0].id), ev: [] });
        }
        const { rows } = await pool.query(`
            SELECT id, accion, entidad_id, usuario_nombre, detalle,
                   TO_CHAR(fecha AT TIME ZONE ${TZ}, 'HH24:MI') AS hora
            FROM bitacora
            WHERE id > $1 AND accion IN ('ABRIR_CAJA', 'CERRAR_CAJA')
            ORDER BY id ASC LIMIT 10
        `, [desde]);
        const ult = await pool.query(`SELECT COALESCE(MAX(id), 0) AS id FROM bitacora`);

        const ev = [];
        for (const r of rows) {
            let detalle = {};
            try { detalle = typeof r.detalle === 'string' ? JSON.parse(r.detalle) : (r.detalle || {}); } catch (_) { }
            const quien = r.usuario_nombre || 'alguien';
            if (r.accion === 'ABRIR_CAJA') {
                ev.push({ id: r.id, t: 'Caja abierta', x: `${quien} abrió caja a las ${r.hora}\nSaldo inicial: ${bs(detalle.saldo_inicial)}` });
            } else {
                const resumen = await textoCierre(r.entidad_id);
                ev.push({ id: r.id, t: 'Caja cerrada', x: `${quien} cerró caja a las ${r.hora}\n${resumen}` });
            }
        }
        res.json({ ult: Number(ult.rows[0].id), ev });
    } catch (error) {
        console.error('Error en /api/reloj/eventos:', error);
        res.status(500).json({ error: 'Error al leer los eventos de caja' });
    }
});

module.exports = router;
