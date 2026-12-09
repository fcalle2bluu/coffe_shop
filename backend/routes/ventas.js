// backend/routes/ventas.js
const express = require('express');
const router = express.Router();
const pool = require('../config/conexion');
const whatsappRoutes = require('./whatsapp');
const { registrarBitacora } = require('../utils/bitacora');
const { exigirRol, usuarioId } = require('../middleware/permisos');

// Middleware para verificar rol administrador
const checkAdminPermission = exigirRol('CAJERO');

// Middleware MESERO o Admin/Cajero: acceso de solo lectura al catálogo para armar pedidos
const checkMeseroLecturaOAdmin = exigirRol('CAJERO', 'MESERO');

// 1. Obtener catálogo de productos para el POS (también accesible para MESERO al armar un pedido)
router.get('/productos', checkMeseroLecturaOAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT p.id, p.nombre, p.precio_venta, p.imagen_url, c.nombre as categoria,
                COALESCE((
                    SELECT SUM(dv.cantidad) FROM detalle_ventas dv WHERE dv.producto_id = p.id
                ), 0) as cantidad_vendida
            FROM productos p
            LEFT JOIN categorias c ON p.categoria_id = c.id
            WHERE p.activo = TRUE
            ORDER BY p.nombre ASC
        `);
        res.json(result.rows);
    } catch (error) {
        console.error('Error al cargar productos:', error);
        res.status(500).json({ error: 'Error al cargar el catálogo' });
    }
});

router.use(checkAdminPermission);

// 1.5. Obtener categorías para el dropdown
router.get('/categorias', async (req, res) => {
    try {
        const result = await pool.query('SELECT id, nombre FROM categorias ORDER BY nombre ASC');
        res.json(result.rows);
    } catch (error) {
        console.error('Error al cargar categorias:', error);
        res.status(500).json({ error: 'Error al cargar categorias' });
    }
});

// 1.5.1 Crear nueva categoría
router.post('/categorias', async (req, res) => {
    const { nombre } = req.body;
    if (!nombre) return res.status(400).json({ error: 'El nombre de la categoría es requerido' });
    try {
        const result = await pool.query(
            'INSERT INTO categorias (nombre) VALUES ($1) RETURNING id, nombre',
            [nombre]
        );
        res.status(201).json(result.rows[0]);
    } catch (error) {
        console.error('Error al crear categoría:', error);
        res.status(500).json({ error: 'Error interno al crear categoría' });
    }
});

// 1.6. Crear nuevo producto
router.post('/productos', async (req, res) => {
    const { nombre, precio_venta, categoria_id, imagen_url } = req.body;
    try {
        const result = await pool.query(
            'INSERT INTO productos (nombre, precio_venta, categoria_id, imagen_url, activo) VALUES ($1, $2, $3, $4, TRUE) RETURNING id',
            [nombre, precio_venta, categoria_id, imagen_url || null]
        );
        const newId = result.rows[0].id;

        // Hook automático asíncrono
        if (whatsappRoutes && typeof whatsappRoutes.syncProductToMeta === 'function') {
            whatsappRoutes.syncProductToMeta(newId).catch(err => console.error("Error de sync automático:", err.message));
        }

        registrarBitacora({
            usuario_id: usuarioId(req),
            accion: 'CREAR_PRODUCTO', entidad_tipo: 'producto', entidad_id: newId,
            detalle: { nombre, precio_venta, categoria_id }
        });

        res.status(201).json({ id: newId });
    } catch (error) {
        console.error('Error al crear producto:', error);
        res.status(500).json({ error: 'Error interno al crear producto' });
    }
});

// 1.7. Modificar producto
router.put('/productos/:id', async (req, res) => {
    const { id } = req.params;
    const { nombre, precio_venta, categoria_id, imagen_url } = req.body;
    try {
        await pool.query(
            'UPDATE productos SET nombre = $1, precio_venta = $2, categoria_id = $3, imagen_url = $4 WHERE id = $5',
            [nombre, precio_venta, categoria_id, imagen_url || null, id]
        );

        // Hook automático asíncrono
        if (whatsappRoutes && typeof whatsappRoutes.syncProductToMeta === 'function') {
            whatsappRoutes.syncProductToMeta(id).catch(err => console.error("Error de sync automático:", err.message));
        }

        registrarBitacora({
            usuario_id: usuarioId(req),
            accion: 'EDITAR_PRODUCTO', entidad_tipo: 'producto', entidad_id: Number(id),
            detalle: { nombre, precio_venta, categoria_id }
        });

        res.json({ success: true });
    } catch (error) {
        console.error('Error al modificar producto:', error);
        res.status(500).json({ error: 'Error interno al modificar producto' });
    }
});

// 1.8. Eliminar producto individual
router.delete('/productos/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM detalle_ventas WHERE producto_id = $1', [id]);
        await pool.query('DELETE FROM productos WHERE id = $1', [id]);

        // Hook automático asíncrono
        if (whatsappRoutes && typeof whatsappRoutes.deleteProductFromMeta === 'function') {
            whatsappRoutes.deleteProductFromMeta(id).catch(err => console.error("Error de sync automático al eliminar:", err.message));
        }

        registrarBitacora({
            usuario_id: usuarioId(req),
            accion: 'ELIMINAR_PRODUCTO', entidad_tipo: 'producto', entidad_id: Number(id)
        });

        res.json({ success: true, message: 'Producto eliminado exitosamente.' });
    } catch (error) {
        console.error('Error al eliminar producto:', error);
        res.status(500).json({ error: 'Error interno al eliminar producto: ' + error.message });
    }
});

// 1.9. Eliminar todos los productos (limpieza)
router.post('/clear-all-products', async (req, res) => {
    try {
        await pool.query('DELETE FROM detalle_ventas');
        await pool.query('DELETE FROM ventas');
        await pool.query('DELETE FROM productos');
        res.json({ success: true, message: 'Todos los productos y ventas han sido eliminados de la base de datos.' });
    } catch (error) {
        console.error('Error al borrar productos:', error);
        res.status(500).json({ error: 'Error interno al limpiar catálogo: ' + error.message });
    }
});

// Ventana del control antiduplicado de la venta directa, en segundos. Los duplicados
// reales que quedaron en los registros ocurrieron todos a menos de 2 segundos; 8 deja
// un margen amplio sobre eso y sigue estando por debajo de lo que tarda una persona en
// cerrar el ticket, volver a armar el carrito y cobrar de nuevo. No conviene agrandarla:
// mientras más larga, más chance de confundir con un duplicado a dos clientes que
// pidieron lo mismo y pagaron igual.
const VENTANA_ANTIDUPLICADO_SEG = 8;
// Número arbitrario: solo sirve para identificar este candado y no chocar con otros.
const CANDADO_VENTA_DIRECTA = 918273646;

// 2. Procesar una nueva venta (Transacción Completa)
router.post('/', async (req, res) => {
    let { usuario_id, total, metodo_pago, detalles } = req.body;

    // Valores por defecto si no vienen especificados
    usuario_id = usuario_id || 1;

    // Validaciones básicas
    if (!detalles || detalles.length === 0) {
        return res.status(400).json({ error: 'El carrito está vacío' });
    }

    const client = await pool.connect();

    try {
        await client.query('BEGIN'); // 🔒 Inicia la transacción

        // La caja del cobro se determina SIEMPRE en el servidor, nunca se confía en un
        // caja_id que mande el cliente: si el turno cambiaba (se cerraba una caja y se
        // abría otra) mientras la pantalla de venta seguía abierta en el navegador sin
        // recargar, el caja_id quedaba pegado en localStorage a la caja ya cerrada y
        // esas ventas desaparecían del turno realmente activo.
        const cajaAbiertaRes = await client.query('SELECT id FROM cajas WHERE fecha_cierre IS NULL ORDER BY id ASC LIMIT 1');
        if (cajaAbiertaRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'No hay una caja abierta. Actualiza la página y abre la caja antes de cobrar.' });
        }
        const caja_id = cajaAbiertaRes.rows[0].id;

        // Paso 0: Control antiduplicado del Punto de Venta directo.
        //
        // Acá no hay comanda que trabar: la venta directa nace del carrito y no tiene
        // un total previo contra el cual contrastarla, así que no existe una "fila
        // padre" que bloquear como sí se hace al cobrar una comanda. La única defensa
        // era que el botón COBRAR se deshabilita al primer clic, y eso vive en la
        // pantalla: no sobrevive a una recarga, a un segundo dispositivo, ni a un
        // reintento del cajero cuando la conexión tarda y parece que no pasó nada.
        // En los registros quedaron 11 ventas repetidas a menos de 2 segundos una de
        // otra (junio y agosto de 2026), imposibles de hacer a mano: después de cobrar
        // hay que cerrar el modal y volver a cargar el carrito.
        //
        // Lo que se hace: se serializan las ventas idénticas con un candado y, si la
        // misma venta ya quedó registrada hace unos segundos, se devuelve ESA venta en
        // lugar de crear otra. El candado es imprescindible: sin él, dos pedidos que
        // llegan juntos se leen el uno al otro como inexistentes (los dos consultan
        // antes de que el otro haya confirmado) y los dos insertan igual, que es
        // exactamente la carrera que causó los duplicados de las comandas.
        //
        // El candado se toma sobre la huella de la venta, no sobre la caja entera, para
        // que dos cobros distintos hechos a la vez no se hagan esperar entre sí.
        const huellaItems = detalles
            .map(i => ({ p: parseInt(i.producto_id, 10), c: parseInt(i.cantidad, 10) }))
            .sort((a, b) => (a.p - b.p) || (a.c - b.c))
            .map(i => `${i.p}x${i.c}`)
            .join(',');
        const huellaVenta = `${caja_id}|${usuario_id}|${total}|${metodo_pago}|${huellaItems}`;
        await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [CANDADO_VENTA_DIRECTA, huellaVenta]);

        // Idéntica = misma caja, mismo cajero, mismo total, mismo método de pago y
        // exactamente los mismos productos con las mismas cantidades. Si cambia aunque
        // sea un ítem, es otra venta y entra normal.
        const repetida = await client.query(`
            SELECT v.id
            FROM ventas v
            WHERE v.comanda_id IS NULL
              AND v.es_historica IS NOT TRUE
              AND v.caja_id = $1
              AND COALESCE(v.usuario_id, -1) = COALESCE($2, -1)
              AND v.total = $3
              AND v.metodo_pago = $4
              AND v.fecha_venta > NOW() - ($5 || ' seconds')::interval
              AND COALESCE((
                    SELECT STRING_AGG(d.producto_id || 'x' || d.cantidad, ',' ORDER BY d.producto_id, d.cantidad)
                    FROM detalle_ventas d WHERE d.venta_id = v.id
              ), '') = $6
            ORDER BY v.id DESC
            LIMIT 1
        `, [caja_id, usuario_id, total, metodo_pago, VENTANA_ANTIDUPLICADO_SEG, huellaItems]);

        if (repetida.rows.length > 0) {
            // No se inventa nada ni se pierde plata: la venta YA está registrada y se
            // devuelve su número de ticket. El aviso que ve el cajero es distinto al de
            // una venta nueva, así que si de verdad eran dos clientes con lo mismo, se
            // da cuenta en el momento y vuelve a cobrar unos segundos después.
            await client.query('ROLLBACK');
            const ventaPrevia = repetida.rows[0].id;
            registrarBitacora({
                usuario_id, accion: 'VENTA_DIRECTA_DUPLICADA_EVITADA', entidad_tipo: 'venta', entidad_id: ventaPrevia,
                detalle: { total, metodo_pago, caja_id, items: huellaItems, ventana_segundos: VENTANA_ANTIDUPLICADO_SEG }
            });
            return res.status(200).json({ venta_id: ventaPrevia, duplicado_evitado: true });
        }

        // Paso 1: Registrar la cabecera de la venta
        const insertVenta = `
            INSERT INTO ventas (usuario_id, caja_id, total, metodo_pago)
            VALUES ($1, $2, $3, $4)
            RETURNING id
        `;
        const resultVenta = await client.query(insertVenta, [usuario_id, caja_id, total, metodo_pago]);
        const ventaId = resultVenta.rows[0].id;

        // Paso 2: Registrar los detalles y descontar del inventario
        for (let item of detalles) {
            // a. Insertarlo en detalle_ventas
            await client.query(`
                INSERT INTO detalle_ventas (venta_id, producto_id, cantidad, precio_unitario, subtotal)
                VALUES ($1, $2, $3, $4, $5)
            `, [ventaId, item.producto_id, item.cantidad, item.precio_unitario, item.subtotal]);

            // El descuento automático por receta se quitó a pedido del dueño: el stock
            // de insumos ahora se lleva por conteo físico (pantalla de inventario) y no
            // restando solo con cada venta. Antes bajaba el stock con cada producto
            // vendido y, como las entradas no se cargaban, quedaba todo clavado en cero
            // por el GREATEST(0, ...).
        }

        await registrarBitacora({
            usuario_id, accion: 'VENTA_DIRECTA', entidad_tipo: 'venta', entidad_id: ventaId,
            detalle: { total, metodo_pago, cantidad_items: detalles.length },
            client
        });

        await client.query('COMMIT'); // ✅ Confirma y guarda todo en la BD

        // Devolver un JSON con el ID de la venta
        res.status(201).json({ venta_id: ventaId });

    } catch (error) {
        await client.query('ROLLBACK'); // ❌ Si algo falla, deshace todos los cambios
        console.error('Error en la transacción de venta:', error);
        
        // Devolver un status 500 con el mensaje de error
        res.status(500).json({ error: error.message || 'Error interno al procesar la venta' });
    } finally {
        client.release(); // Libera la conexión
    }
});

module.exports = router;