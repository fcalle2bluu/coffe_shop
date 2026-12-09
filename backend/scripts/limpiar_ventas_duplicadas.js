// Limpieza de las ventas duplicadas por el cobro doble de comandas.
//
// Qué pasó: hasta el arreglo del 09/12/2026, el cobro de una comanda leía la
// comanda sin trabarla y recién después controlaba si ya estaba pagada. Dos
// cobros que llegaban con milésimas de diferencia (doble clic en "Cobrar", o un
// segundo toque porque la conexión tardaba) pasaban los dos el control y
// registraban los dos su venta. La comanda quedaba cobrada dos veces y el día
// mostraba plata que nunca entró.
//
// Qué hace este script: por cada comanda cuya suma de ventas supera su propio
// total, conserva las ventas más antiguas hasta cubrir exactamente el total y
// borra las que sobran. El detalle de productos se va solo con ellas (la clave
// foránea es ON DELETE CASCADE), así que los reportes por producto también
// quedan bien.
//
// Es conservador a propósito:
//   - Nunca borra una venta si lo que queda no da EXACTO el total de la comanda.
//   - Nunca toca ventas del Punto de Venta directo (sin comanda), porque ahí no
//     hay con qué comparar y no se puede distinguir un duplicado de dos clientes
//     que pagaron lo mismo.
//   - Nunca toca una venta que tenga una factura anotada.
//   - Guarda un respaldo en JSON de todo lo que borra, antes de borrarlo.
//
// Uso:
//   node backend/scripts/limpiar_ventas_duplicadas.js            → solo informa
//   node backend/scripts/limpiar_ventas_duplicadas.js --aplicar  → borra de verdad

const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
const { Client } = require('pg');

const APLICAR = process.argv.includes('--aplicar');

const SQL_DUPLICADAS = `
WITH infladas AS (
    SELECT c.id AS comanda_id, c.total::numeric AS total_comanda
    FROM comandas c
    JOIN ventas v ON v.comanda_id = c.id
    GROUP BY c.id, c.total
    HAVING SUM(v.total) > c.total::numeric + 0.01
),
numeradas AS (
    SELECT v.id, v.comanda_id, v.total::numeric AS monto, v.metodo_pago,
           v.usuario_id, v.caja_id, i.total_comanda,
           TO_CHAR(v.fecha_venta AT TIME ZONE 'America/La_Paz', 'YYYY-MM-DD HH24:MI:SS') AS fecha,
           SUM(v.total::numeric) OVER (PARTITION BY v.comanda_id ORDER BY v.id) AS acumulado
    FROM ventas v
    JOIN infladas i ON i.comanda_id = v.comanda_id
)
SELECT n.*, c.mesa,
       (SELECT COUNT(*) FROM detalle_ventas d WHERE d.venta_id = n.id) AS filas_detalle,
       (SELECT COUNT(*) FROM ventas_factura f WHERE f.venta_id = n.id) AS filas_factura
FROM numeradas n
JOIN comandas c ON c.id = n.comanda_id
WHERE n.acumulado > n.total_comanda + 0.01
ORDER BY n.fecha
`;

// Control de seguridad: en cada comanda afectada, lo que queda después de borrar
// tiene que dar exactamente el total de la comanda. Si alguna no cuadra, no se
// borra nada en absoluto.
const SQL_CONTROL = `
WITH infladas AS (
    SELECT c.id AS comanda_id, c.total::numeric AS total_comanda
    FROM comandas c
    JOIN ventas v ON v.comanda_id = c.id
    GROUP BY c.id, c.total
    HAVING SUM(v.total) > c.total::numeric + 0.01
),
numeradas AS (
    SELECT v.id, v.comanda_id, v.total::numeric AS monto, i.total_comanda,
           SUM(v.total::numeric) OVER (PARTITION BY v.comanda_id ORDER BY v.id) AS acumulado
    FROM ventas v
    JOIN infladas i ON i.comanda_id = v.comanda_id
)
SELECT comanda_id, total_comanda,
       COALESCE(SUM(monto) FILTER (WHERE acumulado <= total_comanda + 0.01), 0) AS queda
FROM numeradas
GROUP BY comanda_id, total_comanda
HAVING COALESCE(SUM(monto) FILTER (WHERE acumulado <= total_comanda + 0.01), 0) <> total_comanda
`;

const bs = (n) => 'Bs. ' + Number(n).toFixed(2);

(async () => {
    const client = new Client({
        host: process.env.DB_HOST,
        database: process.env.DB_NAME,
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        port: process.env.DB_PORT || 5432,
        ssl: { rejectUnauthorized: false },
    });
    await client.connect();

    try {
        const descuadres = await client.query(SQL_CONTROL);
        if (descuadres.rows.length > 0) {
            console.error('✋ No se borra nada: hay comandas donde el corte no da exacto.');
            console.table(descuadres.rows);
            return;
        }

        const dup = await client.query(SQL_DUPLICADAS);
        if (dup.rows.length === 0) {
            console.log('✅ No hay ventas duplicadas. Nada que limpiar.');
            return;
        }

        const conFactura = dup.rows.filter(f => Number(f.filas_factura) > 0);
        if (conFactura.length > 0) {
            console.error('✋ No se borra nada: hay duplicados con factura anotada, hay que verlos a mano.');
            console.table(conFactura.map(f => ({ venta: f.id, comanda: f.comanda_id, monto: f.monto })));
            return;
        }

        const totalBs = dup.rows.reduce((a, f) => a + Number(f.monto), 0);
        const totalDetalle = dup.rows.reduce((a, f) => a + Number(f.filas_detalle), 0);
        const comandas = new Set(dup.rows.map(f => f.comanda_id));

        console.log(`Ventas duplicadas encontradas: ${dup.rows.length}`);
        console.log(`Comandas afectadas:            ${comandas.size}`);
        console.log(`Filas de productos que se van: ${totalDetalle}`);
        console.log(`Dinero inexistente a quitar:   ${bs(totalBs)}`);
        console.log('');

        const porDia = {};
        for (const f of dup.rows) {
            const d = f.fecha.slice(0, 10);
            porDia[d] = porDia[d] || { ventas: 0, bs: 0 };
            porDia[d].ventas++;
            porDia[d].bs += Number(f.monto);
        }
        console.table(Object.entries(porDia).map(([dia, v]) => ({
            dia, ventas: v.ventas, monto: bs(v.bs),
        })));

        if (!APLICAR) {
            console.log('');
            console.log('Esto fue solo un informe. Para borrarlas de verdad:');
            console.log('   node backend/scripts/limpiar_ventas_duplicadas.js --aplicar');
            return;
        }

        const respaldo = path.join(__dirname, `respaldo_ventas_duplicadas_${Date.now()}.json`);
        fs.writeFileSync(respaldo, JSON.stringify(dup.rows, null, 2));
        console.log(`Respaldo guardado en: ${respaldo}`);

        const ids = dup.rows.map(f => f.id);
        await client.query('BEGIN');
        const det = await client.query('DELETE FROM detalle_ventas WHERE venta_id = ANY($1::int[])', [ids]);
        const ven = await client.query('DELETE FROM ventas WHERE id = ANY($1::int[])', [ids]);
        await client.query('COMMIT');

        console.log(`🧹 Borradas ${ven.rowCount} ventas y ${det.rowCount} filas de productos.`);

        const quedan = await client.query(SQL_DUPLICADAS);
        console.log(quedan.rows.length === 0
            ? '✅ Verificado: ya no queda ninguna comanda cobrada de más.'
            : `⚠️ Todavía quedan ${quedan.rows.length} filas, revisar.`);
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('ERROR:', e.message);
        process.exitCode = 1;
    } finally {
        await client.end();
    }
})();
