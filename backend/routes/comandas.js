// backend/routes/comandas.js
const express = require('express');
const router = express.Router();
const pool = require('../config/conexion');
const { registrarBitacora } = require('../utils/bitacora');
const { exigirRol, esAdmin, usuarioId } = require('../middleware/permisos');

// Admin/Cajero: operaciones de caja sobre comandas (cobrar, cambiar estado, etc.)
const checkAdminPermission = exigirRol('CAJERO');
// MESERO o Admin/Cajero: para que el mesero cree/liste/elimine sus propios pedidos
const checkMeseroOAdmin = exigirRol('CAJERO', 'MESERO');
// COCINERO o Admin/Cajero: para la pantalla de cocina (leer/actualizar pendientes)
const checkCocineroOAdmin = exigirRol('CAJERO', 'COCINERO');

// === Rutas de MESERO (deben ir antes del router.use admin-only) ===

// Crear una nueva comanda (Mesero inicia pedido)
router.post('/', checkMeseroOAdmin, async (req, res) => {
    const { mesa, total, detalles, fecha_hora, notas } = req.body;
    // El dueño de la comanda es siempre el usuario autenticado del token, no el
    // que diga el navegador: si una pestaña pisó la sesión de otra en la misma PC,
    // el pedido quedaba registrado a nombre del mesero equivocado.
    const usuario_id = usuarioId(req);

    if (!mesa || !detalles || detalles.length === 0) {
        return res.status(400).json({ error: 'Datos de comanda incompletos o carrito vacío.' });
    }

    // La fecha/hora la manda el navegador del mesero (hora local del punto de venta);
    // si no llega por algún motivo, se usa la hora del servidor como respaldo.
    const fechaHoraCliente = fecha_hora ? new Date(fecha_hora) : new Date();

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Validar si la mesa ya tiene una comanda activa
        const checkQuery = `
            SELECT id FROM comandas
            WHERE mesa = $1 AND estado IN ('CREADA', 'ENTREGADA')
            LIMIT 1
        `;
        const checkResult = await client.query(checkQuery, [mesa]);
        if (checkResult.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: `La mesa ${mesa} ya tiene una comanda activa.` });
        }

        // Obtener caja abierta (si existe)
        const cajaRes = await client.query(`
            SELECT id FROM cajas WHERE fecha_cierre IS NULL ORDER BY id ASC LIMIT 1
        `);
        const cajaId = cajaRes.rows.length > 0 ? cajaRes.rows[0].id : null;

        // Número de pedido correlativo por turno: arranca en 1 con cada turno nuevo.
        // Se cuenta contra caja_id_creacion (el turno en el que se CREA el pedido),
        // no contra caja_id, porque ese último se reasigna al cobrar: un pedido
        // tomado en el turno de mañana y cobrado en el de tarde se mudaba de turno
        // llevándose su número, y el turno de tarde terminaba sin un #1 y con
        // números repetidos.
        // Si no hay turno abierto se acota por el día, para que igual haya control.
        if (cajaId) {
            // Bloquea la fila del turno mientras se calcula el número: si dos
            // meseros guardan a la vez, el segundo espera y no se lleva el mismo.
            await client.query('SELECT id FROM cajas WHERE id = $1 FOR UPDATE', [cajaId]);
        }
        const numeroComandaRes = cajaId
            ? await client.query(`SELECT COALESCE(MAX(numero_comanda), 0) + 1 AS siguiente FROM comandas WHERE caja_id_creacion = $1`, [cajaId])
            : await client.query(`SELECT COALESCE(MAX(numero_comanda), 0) + 1 AS siguiente FROM comandas WHERE caja_id_creacion IS NULL AND fecha_creacion::date = CURRENT_DATE`);
        const numeroComanda = numeroComandaRes.rows[0].siguiente;

        // 1. Insertar Cabecera de Comanda
        const insertComanda = `
            INSERT INTO comandas (mesa, usuario_id, caja_id, caja_id_creacion, estado, estado_cocina, total, fecha_hora_cliente, notas, numero_comanda, fecha_pendiente_desde)
            VALUES ($1, $2, $3, $3, 'CREADA', 'PENDIENTE', $4, $5, $6, $7, CURRENT_TIMESTAMP)
            RETURNING id, numero_comanda
        `;
        const resultComanda = await client.query(insertComanda, [mesa, usuario_id, cajaId, total, fechaHoraCliente, notas || null, numeroComanda]);
        const comandaId = resultComanda.rows[0].id;

        // 2. Insertar Detalle de Comanda
        for (let item of detalles) {
            await client.query(`
                INSERT INTO detalle_comandas (comanda_id, producto_id, cantidad, precio_unitario, subtotal, notas)
                VALUES ($1, $2, $3, $4, $5, $6)
            `, [comandaId, item.producto_id, item.cantidad, item.precio_unitario, item.subtotal, item.notas || null]);
        }

        await client.query('COMMIT');

        registrarBitacora({
            usuario_id, accion: 'CREAR_COMANDA', entidad_tipo: 'comanda', entidad_id: comandaId,
            detalle: { mesa, numero_comanda: numeroComanda, total, cantidad_items: detalles.length }
        });

        res.status(201).json({ success: true, comanda_id: comandaId, numero_comanda: numeroComanda });

    } catch (error) {
        await client.query('ROLLBACK');
        // 23505 = unique_violation en idx_comandas_mesa_activa_unica: dos meseros
        // mandaron un pedido a la misma mesa casi al mismo tiempo y ambos pasaron el
        // SELECT de arriba antes de que el primero terminara de insertar. La base de
        // datos frena al segundo; acá se lo transforma en el mismo mensaje claro que
        // ya se usa cuando el SELECT sí lo detecta a tiempo.
        if (error.code === '23505') {
            return res.status(400).json({ error: `La mesa ${mesa} ya tiene una comanda activa.` });
        }
        console.error('Error al crear comanda:', error);
        res.status(500).json({ error: 'Error interno al guardar comanda: ' + error.message });
    } finally {
        client.release();
    }
});

// Listar TODAS las comandas activas (pendientes de cobro) para la pestaña "Control":
// visible para cualquier mesero, sin importar quién la creó ni el día, ya que el
// salón es compartido y cualquier mesero puede necesitar sumar o revisar una mesa.
router.get('/mesero/activas', checkMeseroOAdmin, async (req, res) => {
    try {
        const query = `
            SELECT c.*, u.nombre as mesero_nombre,
                (
                    SELECT json_agg(json_build_object(
                        'id', dc.id,
                        'producto_id', dc.producto_id,
                        'nombre', p.nombre,
                        'cantidad', dc.cantidad,
                        'precio_unitario', dc.precio_unitario,
                        'subtotal', dc.subtotal,
                        'notas', dc.notas
                    ) ORDER BY dc.id)
                    FROM detalle_comandas dc
                    JOIN productos p ON dc.producto_id = p.id
                    WHERE dc.comanda_id = c.id
                ) as items
            FROM comandas c
            LEFT JOIN usuarios u ON c.usuario_id = u.id
            WHERE c.estado IN ('CREADA', 'ENTREGADA')
            ORDER BY c.fecha_creacion DESC
        `;
        const result = await pool.query(query);
        res.json(result.rows);
    } catch (error) {
        console.error('Error al obtener comandas activas:', error);
        res.status(500).json({ error: 'Error al obtener comandas activas' });
    }
});

// Editar una comanda activa: permite cambiar cantidades, agregar/quitar productos y notas.
// Al guardar, se reemplaza el detalle completo y se marca estado_cocina = PENDIENTE para que cocina
// vea el pedido actualizado en su próxima consulta (mismo mecanismo que una comanda nueva).
// Solo ADMIN puede editar el contenido de un pedido ya creado (mesero y cajero ya no pueden,
// para evitar que se altere un pedido después de que el cliente lo confirmó).
router.put('/mesero/:id', checkMeseroOAdmin, async (req, res) => {
    const { id } = req.params;
    const { detalles, total, notas } = req.body;

    if (!esAdmin(req)) {
        return res.status(403).json({ error: 'Acceso denegado: solo un administrador puede editar un pedido ya creado.' });
    }

    if (!detalles || detalles.length === 0) {
        return res.status(400).json({ error: 'La comanda debe tener al menos un producto.' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const comandaRes = await client.query('SELECT estado FROM comandas WHERE id = $1', [id]);
        if (comandaRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Comanda no encontrada.' });
        }

        const comanda = comandaRes.rows[0];
        if (comanda.estado === 'PAGADA') {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'No se puede editar una comanda ya cobrada.' });
        }

        // Reemplazar el detalle completo (más simple y confiable que hacer un diff item por item).
        // es_nuevo lo calcula el cliente (que ya sabe qué se sumó en esta edición) y es opcional:
        // si no llega (apps o pantallas viejas), queda en false y simplemente no se resalta nada.
        await client.query('DELETE FROM detalle_comandas WHERE comanda_id = $1', [id]);
        for (const item of detalles) {
            await client.query(`
                INSERT INTO detalle_comandas (comanda_id, producto_id, cantidad, precio_unitario, subtotal, notas, es_nuevo)
                VALUES ($1, $2, $3, $4, $5, $6, $7)
            `, [id, item.producto_id, item.cantidad, item.precio_unitario, item.subtotal, item.notas || null, item.es_nuevo === true]);
        }

        await client.query(`
            UPDATE comandas
            SET total = $1, notas = $2, estado_cocina = 'PENDIENTE', fecha_actualizacion = CURRENT_TIMESTAMP, fecha_pendiente_desde = CURRENT_TIMESTAMP, version = version + 1
            WHERE id = $3
        `, [total, notas || null, id]);

        await client.query('COMMIT');

        registrarBitacora({
            usuario_id: usuarioId(req),
            accion: 'EDITAR_COMANDA', entidad_tipo: 'comanda', entidad_id: Number(id),
            detalle: { total, cantidad_items: detalles.length }
        });

        res.json({ success: true, message: 'Comanda actualizada correctamente' });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error al editar comanda:', error);
        res.status(500).json({ error: 'Error interno al editar comanda: ' + error.message });
    } finally {
        client.release();
    }
});

// Agregar productos nuevos a una comanda activa (ej. una mesa ocupada pide una
// segunda ronda) SIN tocar los ítems que ya estaban. A diferencia de PUT /mesero/:id
// (edición completa, solo ADMIN), esto solo inserta líneas nuevas y no permite
// cambiar/quitar lo ya pedido — por eso mesero y cajero sí pueden usarlo.
router.put('/mesero/:id/agregar-items', checkMeseroOAdmin, async (req, res) => {
    const { id } = req.params;
    const { detalles_nuevos, notas_extra } = req.body;

    if (!detalles_nuevos || detalles_nuevos.length === 0) {
        return res.status(400).json({ error: 'No hay productos nuevos para agregar.' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const comandaRes = await client.query('SELECT estado, notas FROM comandas WHERE id = $1 FOR UPDATE', [id]);
        if (comandaRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Comanda no encontrada.' });
        }

        const comanda = comandaRes.rows[0];
        if (comanda.estado === 'PAGADA') {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'No se puede agregar productos a una comanda ya cobrada.' });
        }

        for (const item of detalles_nuevos) {
            await client.query(`
                INSERT INTO detalle_comandas (comanda_id, producto_id, cantidad, precio_unitario, subtotal, notas, es_nuevo)
                VALUES ($1, $2, $3, $4, $5, $6, TRUE)
            `, [id, item.producto_id, item.cantidad, item.precio_unitario, item.subtotal, item.notas || null]);
        }

        const totalRes = await client.query('SELECT COALESCE(SUM(subtotal), 0) AS total FROM detalle_comandas WHERE comanda_id = $1', [id]);
        const notasCombinadas = [comanda.notas || '', notas_extra || ''].filter(n => n).join(' | ');

        await client.query(`
            UPDATE comandas
            SET total = $1, notas = $2, estado_cocina = 'PENDIENTE', fecha_actualizacion = CURRENT_TIMESTAMP, fecha_pendiente_desde = CURRENT_TIMESTAMP, version = version + 1
            WHERE id = $3
        `, [totalRes.rows[0].total, notasCombinadas || null, id]);

        await client.query('COMMIT');

        registrarBitacora({
            usuario_id: usuarioId(req),
            accion: 'AGREGAR_ITEMS_COMANDA', entidad_tipo: 'comanda', entidad_id: Number(id),
            detalle: { cantidad_items_nuevos: detalles_nuevos.length }
        });

        res.json({ success: true, message: 'Productos agregados correctamente' });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error al agregar items a comanda:', error);
        res.status(500).json({ error: 'Error interno al agregar productos: ' + error.message });
    } finally {
        client.release();
    }
});

// Mover una comanda activa a otra mesa (el cliente se cambió de lugar). Cualquier
// mesero puede mover cualquier comanda activa (el salón es compartido, mismo
// criterio que editar). No se toca el detalle ni el total, solo el número de mesa.
router.put('/mesero/:id/mover-mesa', checkMeseroOAdmin, async (req, res) => {
    const { id } = req.params;
    const { nueva_mesa } = req.body;
    const usuario_id = usuarioId(req);

    if (!nueva_mesa) {
        return res.status(400).json({ error: 'Falta indicar la mesa de destino.' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const comandaRes = await client.query('SELECT mesa, estado FROM comandas WHERE id = $1', [id]);
        if (comandaRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Comanda no encontrada.' });
        }

        const comanda = comandaRes.rows[0];
        if (comanda.estado === 'PAGADA') {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'No se puede mover una comanda ya cobrada.' });
        }

        if (String(comanda.mesa) === String(nueva_mesa)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'La comanda ya está en esa mesa.' });
        }

        const ocupadaRes = await client.query(
            `SELECT id FROM comandas WHERE mesa = $1 AND estado IN ('CREADA', 'ENTREGADA') LIMIT 1`,
            [nueva_mesa]
        );
        if (ocupadaRes.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: `La mesa ${nueva_mesa} ya tiene una comanda activa.` });
        }

        await client.query(
            `UPDATE comandas SET mesa = $1, fecha_actualizacion = CURRENT_TIMESTAMP, version = version + 1 WHERE id = $2`,
            [nueva_mesa, id]
        );

        await client.query('COMMIT');

        registrarBitacora({
            usuario_id, accion: 'MOVER_MESA', entidad_tipo: 'comanda', entidad_id: Number(id),
            detalle: { mesa_anterior: comanda.mesa, mesa_nueva: nueva_mesa }
        });

        res.json({ success: true, message: `Comanda movida de la mesa ${comanda.mesa} a la mesa ${nueva_mesa}.` });
    } catch (error) {
        await client.query('ROLLBACK');
        // 23505 = unique_violation en idx_comandas_mesa_activa_unica: dos meseros
        // movieron/crearon una comanda a la misma mesa destino casi al mismo tiempo.
        if (error.code === '23505') {
            return res.status(400).json({ error: `La mesa ${nueva_mesa} ya tiene una comanda activa.` });
        }
        console.error('Error al mover comanda de mesa:', error);
        res.status(500).json({ error: 'Error interno al mover la comanda: ' + error.message });
    } finally {
        client.release();
    }
});

// Solicitar reimpresión manual desde "Control" (el mesero pide que la comanda se
// vuelva a imprimir/mostrar en cocina, sin necesidad de cambiar productos). Se
// incrementa version para que la app de cocina la detecte y reimprima, y vuelve
// a marcarla como PENDIENTE por si ya estaba completada/rechazada.
router.post('/mesero/:id/imprimir', checkMeseroOAdmin, async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query(`
            UPDATE comandas
            SET estado_cocina = 'PENDIENTE', fecha_actualizacion = CURRENT_TIMESTAMP, fecha_pendiente_desde = CURRENT_TIMESTAMP, version = version + 1
            WHERE id = $1
            RETURNING id, version
        `, [id]);
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Comanda no encontrada.' });
        }
        res.json({ success: true, message: 'Se solicitó la reimpresión a cocina', version: result.rows[0].version });
    } catch (error) {
        console.error('Error al solicitar reimpresión:', error);
        res.status(500).json({ error: 'Error al solicitar reimpresión: ' + error.message });
    }
});

// Eliminar una comanda activa desde "Control" (cualquier mesero, admin o cajero, ya que el salón es compartido)
router.delete('/:id', checkMeseroOAdmin, async (req, res) => {
    const { id } = req.params;

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const comandaRes = await client.query('SELECT estado, mesa, total FROM comandas WHERE id = $1', [id]);
        if (comandaRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Comanda no encontrada.' });
        }

        const comanda = comandaRes.rows[0];
        if (comanda.estado === 'PAGADA') {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'No se puede eliminar una comanda ya cobrada.' });
        }

        await client.query('DELETE FROM detalle_comandas WHERE comanda_id = $1', [id]);
        await client.query('DELETE FROM comandas WHERE id = $1', [id]);

        await client.query('COMMIT');

        registrarBitacora({
            usuario_id: usuarioId(req),
            accion: 'ELIMINAR_COMANDA', entidad_tipo: 'comanda', entidad_id: Number(id),
            detalle: { mesa: comanda.mesa, total: comanda.total, estado_previo: comanda.estado }
        });

        res.json({ success: true, message: 'Comanda eliminada correctamente' });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error al eliminar comanda:', error);
        res.status(500).json({ error: 'Error al eliminar comanda: ' + error.message });
    } finally {
        client.release();
    }
});

// === Rutas de COCINERO (deben ir antes del router.use admin-only) ===

// Obtener las comandas pendientes para la pantalla/impresión de cocina
router.get('/cocina/pendientes', checkCocineroOAdmin, async (req, res) => {
    try {
        const query = `
            SELECT c.id, c.mesa, c.total, c.fecha_creacion, c.fecha_hora_cliente, c.estado, c.estado_cocina, c.notas, c.version, c.numero_comanda, u.nombre as mesero_nombre,
                (
                    SELECT json_agg(json_build_object('producto_id', dc.producto_id, 'nombre', p.nombre, 'cantidad', dc.cantidad, 'notas', dc.notas, 'es_nuevo', dc.es_nuevo, 'precio_unitario', dc.precio_unitario, 'subtotal', dc.subtotal))
                    FROM detalle_comandas dc
                    JOIN productos p ON dc.producto_id = p.id
                    WHERE dc.comanda_id = c.id
                ) as items
            FROM comandas c
            LEFT JOIN usuarios u ON c.usuario_id = u.id
            WHERE c.estado_cocina = 'PENDIENTE' AND c.estado IN ('CREADA', 'ENTREGADA')
            ORDER BY c.fecha_creacion ASC
        `;
        const result = await pool.query(query);
        res.json(result.rows);
    } catch (error) {
        console.error('Error al obtener comandas pendientes de cocina:', error);
        res.status(500).json({ error: 'Error al obtener comandas pendientes de cocina' });
    }
});

// Reclamo atómico de impresión: cuando hay más de una pantalla/tablet de cocina
// abierta a la vez, cada una revisaba por su cuenta qué imprimir (sin coordinarse
// entre sí), y el mismo pedido terminaba imprimiéndose una vez por cada dispositivo.
// Antes de imprimir, cada dispositivo debe "reclamar" la versión de la comanda acá:
// el UPDATE solo avanza version_impresa si nadie más ya reclamó esa versión o una
// más nueva (WHERE version_impresa < $2), así que solo el primero que llega gana
// (gracias al bloqueo de fila implícito del UPDATE) y los demás reciben puede_imprimir:false.
// De paso, se limpia es_nuevo (nunca se borraba) para que un ítem agregado no vuelva
// a aparecer como "nuevo" en una reimpresión posterior de una versión más vieja.
router.post('/:id/reclamar-impresion', checkCocineroOAdmin, async (req, res) => {
    const { id } = req.params;
    const version = parseInt(req.body.version, 10) || 1;

    try {
        const result = await pool.query(
            'UPDATE comandas SET version_impresa = $2 WHERE id = $1 AND version_impresa < $2 RETURNING id',
            [id, version]
        );
        const puedeImprimir = result.rows.length > 0;
        if (puedeImprimir) {
            await pool.query('UPDATE detalle_comandas SET es_nuevo = FALSE WHERE comanda_id = $1', [id]);
        }
        res.json({ puede_imprimir: puedeImprimir });
    } catch (error) {
        console.error('Error al reclamar impresión de comanda:', error);
        res.status(500).json({ error: 'Error al reclamar impresión de comanda' });
    }
});

// Actualizar el estado de cocina de una comanda (RECHAZADA / COMPLETADA)
router.put('/:id/estado-cocina', checkCocineroOAdmin, async (req, res) => {
    const { id } = req.params;
    const { estado_cocina } = req.body;

    if (!['RECHAZADA', 'COMPLETADA'].includes(estado_cocina)) {
        return res.status(400).json({ error: "El estado de cocina debe ser 'RECHAZADA' o 'COMPLETADA'." });
    }

    try {
        const result = await pool.query(
            'UPDATE comandas SET estado_cocina = $1, fecha_actualizacion = CURRENT_TIMESTAMP, fecha_completada_desde = CURRENT_TIMESTAMP WHERE id = $2 RETURNING id',
            [estado_cocina, id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Comanda no encontrada.' });
        }

        registrarBitacora({
            usuario_id: usuarioId(req),
            accion: 'CAMBIAR_ESTADO_COCINA', entidad_tipo: 'comanda', entidad_id: Number(id),
            detalle: { estado_cocina }
        });

        res.json({ success: true, message: `Comanda actualizada a estado de cocina ${estado_cocina}` });
    } catch (error) {
        console.error('Error al actualizar estado de cocina:', error);
        res.status(500).json({ error: 'Error al actualizar estado de cocina' });
    }
});

// Obtener el estado consolidado de las mesas activas (mesero también lo necesita
// para saber qué mesa está libre/ocupada al elegir dónde mandar el pedido)
router.get('/mesas-estado', checkMeseroOAdmin, async (req, res) => {
    try {
        const query = `
            SELECT c.*, u.nombre as mesero_nombre,
                (
                    SELECT json_agg(json_build_object(
                        'id', dc.id,
                        'producto_id', dc.producto_id,
                        'nombre', p.nombre,
                        'cantidad', dc.cantidad,
                        'precio_unitario', dc.precio_unitario,
                        'subtotal', dc.subtotal,
                        'notas', dc.notas
                    ) ORDER BY dc.id)
                    FROM detalle_comandas dc
                    JOIN productos p ON dc.producto_id = p.id
                    WHERE dc.comanda_id = c.id
                ) as items
            FROM comandas c
            LEFT JOIN usuarios u ON c.usuario_id = u.id
            WHERE c.estado IN ('CREADA', 'ENTREGADA')
        `;
        const result = await pool.query(query);
        
        // Crear mapa de comandas activas por mesa
        const comandasActivas = {};
        result.rows.forEach(c => {
            comandasActivas[c.mesa] = c;
        });

        // Obtener mesas desde la base de datos
        const mesasQuery = `
            SELECT * FROM mesas 
            WHERE activo = true 
            ORDER BY piso DESC, COALESCE(NULLIF(regexp_replace(numero, '[^0-9]', '', 'g'), '')::int, 999999) ASC, numero ASC
        `;
        const mesasResult = await pool.query(mesasQuery);

        const mesas = mesasResult.rows.map(m => {
            const comanda = comandasActivas[m.numero];
            return {
                id: m.id,
                mesa: m.numero, // Mantener clave 'mesa' para compatibilidad
                piso: m.piso,
                pos_x: m.pos_x,
                pos_y: m.pos_y,
                estado: comanda ? 'ocupada' : 'libre',
                comanda: comanda || null
            };
        });
        
        res.json(mesas);
    } catch (error) {
        console.error('Error al obtener estado de mesas:', error);
        res.status(500).json({ error: 'Error al obtener estado de mesas: ' + error.message });
    }
});

// Estado fresco de UNA mesa puntual, para mesero: se usa justo antes de generar/sumar
// un pedido, para no decidir con el snapshot de /mesas-estado que el cliente cargó
// al abrir la pantalla y que puede haber quedado desactualizado (otro mesero pudo
// haber ocupado o liberado esa mesa mientras tanto). Mismo shape que el endpoint
// equivalente de administrador (GET /mesa/:numero, más abajo), pero accesible para
// MESERO también.
router.get('/mesa/mesero/:numero', checkMeseroOAdmin, async (req, res) => {
    const { numero } = req.params;
    try {
        const queryComanda = `
            SELECT c.*, u.nombre as mesero_nombre
            FROM comandas c
            LEFT JOIN usuarios u ON c.usuario_id = u.id
            WHERE c.mesa = $1 AND c.estado IN ('CREADA', 'ENTREGADA')
            LIMIT 1
        `;
        const resultComanda = await pool.query(queryComanda, [numero]);

        if (resultComanda.rows.length === 0) {
            return res.json({ activa: false });
        }

        const comanda = resultComanda.rows[0];

        const queryDetalle = `
            SELECT dc.*, p.nombre as producto_nombre
            FROM detalle_comandas dc
            JOIN productos p ON dc.producto_id = p.id
            WHERE dc.comanda_id = $1
        `;
        const resultDetalle = await pool.query(queryDetalle, [comanda.id]);

        res.json({
            activa: true,
            comanda: comanda,
            items: resultDetalle.rows
        });
    } catch (error) {
        console.error(`Error al obtener estado fresco de mesa ${numero}:`, error);
        res.status(500).json({ error: 'Error al obtener el estado de la mesa' });
    }
});

router.use(checkAdminPermission);

// 1. Obtener todas las comandas activas (CREADA, ENTREGADA)
router.get('/', async (req, res) => {
    try {
        const query = `
            SELECT c.*, u.nombre as mesero_nombre
            FROM comandas c
            LEFT JOIN usuarios u ON c.usuario_id = u.id
            WHERE c.estado IN ('CREADA', 'ENTREGADA')
            ORDER BY c.fecha_creacion DESC
        `;
        const result = await pool.query(query);
        res.json(result.rows);
    } catch (error) {
        console.error('Error al obtener comandas:', error);
        res.status(500).json({ error: 'Error al obtener comandas' });
    }
});

// 3. Obtener el detalle de una comanda activa por número de mesa
router.get('/mesa/:numero', async (req, res) => {
    const { numero } = req.params;
    try {
        // Obtener cabecera
        const queryComanda = `
            SELECT c.*, u.nombre as mesero_nombre
            FROM comandas c
            LEFT JOIN usuarios u ON c.usuario_id = u.id
            WHERE c.mesa = $1 AND c.estado IN ('CREADA', 'ENTREGADA')
            LIMIT 1
        `;
        const resultComanda = await pool.query(queryComanda, [numero]);
        
        if (resultComanda.rows.length === 0) {
            return res.json({ activa: false });
        }

        const comanda = resultComanda.rows[0];

        // Obtener detalles del pedido
        const queryDetalle = `
            SELECT dc.*, p.nombre as producto_nombre, p.imagen_url
            FROM detalle_comandas dc
            JOIN productos p ON dc.producto_id = p.id
            WHERE dc.comanda_id = $1
        `;
        const resultDetalle = await pool.query(queryDetalle, [comanda.id]);

        res.json({
            activa: true,
            comanda: comanda,
            items: resultDetalle.rows
        });
    } catch (error) {
        console.error(`Error al obtener comanda de mesa ${numero}:`, error);
        res.status(500).json({ error: 'Error al obtener comanda de la mesa' });
    }
});

// 5. Cambiar el estado de la comanda (ej: CREADA -> ENTREGADA, o CANCELADA)
// OJO: 'PAGADA' está deliberadamente excluida de este endpoint — ese estado solo lo
// debe poner /:id/pagar (el único lugar que además registra la venta real). Antes se
// podía marcar una comanda como PAGADA acá sin ninguna venta detrás, dejando una
// mesa "cobrada" fantasma sin plata registrada.
const ESTADOS_PERMITIDOS_VIA_ESTADO = ['CREADA', 'ENTREGADA', 'CANCELADA'];
router.put('/:id/estado', async (req, res) => {
    const { id } = req.params;
    const { estado } = req.body;

    if (!estado) {
        return res.status(400).json({ error: 'El estado es requerido.' });
    }
    if (!ESTADOS_PERMITIDOS_VIA_ESTADO.includes(estado)) {
        return res.status(400).json({ error: `Estado no permitido por esta vía: ${estado}` });
    }

    try {
        const query = `
            UPDATE comandas
            SET estado = $1, fecha_actualizacion = CURRENT_TIMESTAMP
            WHERE id = $2
            RETURNING id
        `;
        const result = await pool.query(query, [estado, id]);

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Comanda no encontrada.' });
        }

        registrarBitacora({
            usuario_id: usuarioId(req),
            accion: 'CAMBIAR_ESTADO_COMANDA', entidad_tipo: 'comanda', entidad_id: Number(id),
            detalle: { estado }
        });

        res.json({ success: true, message: `Comanda actualizada a estado ${estado}` });
    } catch (error) {
        console.error('Error al actualizar comanda:', error);
        res.status(500).json({ error: 'Error al actualizar comanda' });
    }
});

// 6. Procesar Pago y Finalizar Venta (Comanda -> Venta)
router.post('/:id/pagar', async (req, res) => {
    const { id } = req.params;
    const { metodo_pago, pagos, factura } = req.body;
    // Cobro con factura: el cajero carga razón social y NIT. La factura no se
    // emite acá, solo queda anotada para que el administrador la emita en el
    // otro sistema y después la tilde en la pantalla de Caja.
    const conFactura = factura && typeof factura === 'object';
    // Se recortan al largo de la columna a propósito. El anotado de la factura va
    // dentro de la misma transacción que el cobro, así que cualquier error ahí
    // tiraría abajo la venta entera: una razón social larguísima no puede ser el
    // motivo de que un cobro no quede registrado.
    const recortar = (v, largo) => (v || '').toString().trim().slice(0, largo);
    const razonSocial = conFactura ? recortar(factura.razon_social, 200) : '';
    const nitFactura = conFactura ? recortar(factura.nit, 40) : '';
    // El teléfono es opcional: sirve para avisarle al cliente cuando la factura
    // esté lista, pero no se le va a negar la factura a quien no lo quiera dar.
    const telefonoFactura = conFactura ? recortar(factura.telefono, 30) : '';
    // La venta se registra a nombre de quien está realmente autenticado cobrando,
    // no del usuario_id que mande el navegador (que podía venir pisado por otra
    // pestaña y dejaba la venta contabilizada al cajero equivocado).
    const usuario_id = usuarioId(req);
    const pagosBody = Array.isArray(pagos) ? pagos : null;

    if (!pagosBody && !metodo_pago) {
        return res.status(400).json({ error: 'El método de pago es requerido.' });
    }
    if (conFactura && (!razonSocial || !nitFactura)) {
        return res.status(400).json({ error: 'Para cobrar con factura hacen falta la razón social y el NIT.' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // 1. Obtener la comanda y sus productos.
        //
        // FOR UPDATE es imprescindible, no un detalle: traba la fila de la comanda
        // hasta que esta transacción termine. Sin eso, dos cobros de la misma
        // comanda que llegaban casi al mismo tiempo (un doble clic en "Cobrar", o
        // el cajero tocando de nuevo porque la conexión tardaba) leían los dos la
        // comanda como "ENTREGADA", los dos pasaban el control de "ya está pagada"
        // de más abajo, y los dos registraban su venta: la comanda quedaba cobrada
        // dos veces y el día aparecía con plata que nunca entró. Con la traba, el
        // segundo cobro espera al primero y recién entonces lee la comanda, que ya
        // figura PAGADA, así que se rechaza como corresponde.
        const comandaRes = await client.query('SELECT * FROM comandas WHERE id = $1 FOR UPDATE', [id]);
        if (comandaRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Comanda no encontrada.' });
        }

        const comanda = comandaRes.rows[0];
        if (comanda.estado === 'PAGADA' || comanda.estado === 'CANCELADA') {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Esta comanda ya está cerrada o cancelada.' });
        }

        const totalComanda = parseFloat(comanda.total);

        // Cobro dividido: una lista de {metodo_pago, monto} que debe sumar el total.
        // Cobro normal (compatibilidad hacia atrás): un solo pago por el total completo.
        let listaPagos;
        if (pagosBody && pagosBody.length > 0) {
            listaPagos = pagosBody.map(p => ({
                metodo_pago: (p.metodo_pago || '').toString(),
                monto: parseFloat(p.monto)
            }));
            if (listaPagos.some(p => !p.metodo_pago || !(p.monto > 0))) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: 'Cada pago debe tener un método y un monto mayor a cero.' });
            }
            const sumaPagos = listaPagos.reduce((acc, p) => acc + p.monto, 0);
            if (Math.abs(sumaPagos - totalComanda) > 0.05) {
                await client.query('ROLLBACK');
                return res.status(400).json({
                    error: `La suma de los pagos (Bs. ${sumaPagos.toFixed(2)}) no coincide con el total de la comanda (Bs. ${totalComanda.toFixed(2)}).`
                });
            }
        } else {
            listaPagos = [{ metodo_pago, monto: totalComanda }];
        }

        // Obtener caja abierta para el cobro
        const cajaRes = await client.query(`
            SELECT id FROM cajas WHERE fecha_cierre IS NULL ORDER BY id ASC LIMIT 1
        `);
        if (cajaRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'No se puede cobrar si no hay una caja abierta.' });
        }
        const cajaId = cajaRes.rows[0].id;

        // Obtener los detalles de la comanda
        const detallesRes = await client.query(
            'SELECT * FROM detalle_comandas WHERE comanda_id = $1',
            [id]
        );
        const detalles = detallesRes.rows;

        // 2. Registrar una fila en 'ventas' por cada método de pago usado (una sola
        // en el cobro normal). Todas quedan vinculadas a la comanda (comanda_id) para
        // poder reconstruir el total y el desglose real al imprimir el comprobante.
        // Los productos y el descuento de inventario solo se registran una vez,
        // contra la primera venta, para no duplicarlos entre los distintos pagos.
        let ventaPrincipalId = null;
        for (let i = 0; i < listaPagos.length; i++) {
            const pago = listaPagos[i];
            const insertVenta = `
                INSERT INTO ventas (usuario_id, caja_id, total, metodo_pago, fecha_venta, comanda_id)
                VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, $5)
                RETURNING id
            `;
            const resultVenta = await client.query(insertVenta, [
                usuario_id || comanda.usuario_id,
                cajaId,
                pago.monto,
                pago.metodo_pago,
                id
            ]);
            const ventaId = resultVenta.rows[0].id;

            if (i !== 0) continue;
            ventaPrincipalId = ventaId;

            // 3. Registrar los productos en 'detalle_ventas' (solo en la venta principal)
            for (let item of detalles) {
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
        }

        // 3.5 Dejar anotada la factura por emitir, si el cobro fue con factura.
        // Va contra la venta principal: el monto es el total de la comanda, no el
        // de un pago suelto, porque la factura se emite por el consumo completo
        // aunque se haya pagado en dos métodos.
        if (conFactura && ventaPrincipalId) {
            await client.query(`
                INSERT INTO ventas_factura
                    (venta_id, comanda_id, mesa, razon_social, nit, telefono, monto, metodo_pago, fecha)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, (CURRENT_TIMESTAMP AT TIME ZONE 'America/La_Paz')::date)
                ON CONFLICT (venta_id) DO NOTHING
            `, [
                ventaPrincipalId,
                Number(id),
                recortar(comanda.mesa, 60),
                razonSocial,
                nitFactura,
                telefonoFactura || null,
                totalComanda,
                recortar(listaPagos.map(p => p.metodo_pago).join(' + '), 40),
            ]);
        }

        // 4. Actualizar estado de comanda a PAGADA
        await client.query(`
            UPDATE comandas
            SET estado = 'PAGADA', caja_id = $1, fecha_actualizacion = CURRENT_TIMESTAMP
            WHERE id = $2
        `, [cajaId, id]);

        await registrarBitacora({
            usuario_id: usuario_id || comanda.usuario_id, accion: 'COBRAR_COMANDA', entidad_tipo: 'comanda', entidad_id: Number(id),
            detalle: {
                mesa: comanda.mesa, total: totalComanda, pagos: listaPagos,
                venta_id_principal: ventaPrincipalId,
                ...(conFactura ? { factura: { razon_social: razonSocial, nit: nitFactura, telefono: telefonoFactura } } : {}),
            },
            client
        });

        await client.query('COMMIT');
        res.status(201).json({ success: true, venta_id: ventaPrincipalId, con_factura: !!conFactura });

    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error al procesar pago de comanda:', error);
        res.status(500).json({ error: 'Error interno al procesar el pago: ' + error.message });
    } finally {
        client.release();
    }
});

module.exports = router;
