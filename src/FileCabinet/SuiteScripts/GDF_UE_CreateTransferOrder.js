/**
 * @NApiVersion 2.1
 * @NScriptType UserEventScript
 * @NModuleScope Public
 * @Author: AYadav | SIKICH | 05/12/2026
 * @Description GDF | UE | CreateTransferOrder
 *              User Event script that automatically creates a Transfer Order for all
 *              lines/quantities on a Sales Order when all of the following criteria are met:
 *                - Customer               = [Script Parameter] custscript_gdf_customer
 *                - Sales Channel (Native) = [Script Parameter] custscript_gdf_sales_channel
 *                - Warehouse              = [Script Parameter] custscript_gdf_from_warehouse
 *                - Status                 = Pending Fulfillment
 *              The Transfer Order is created From the configured warehouse To the configured
 *              destination warehouse. After creation, both records are cross-linked via
 *              custbody_gdf_linkedtransaction. Triggers on new SO creation (Create) and on
 *              approval transition from Pending Approval to Pending Fulfillment.
 *
 * Script Parameters:
 *   custscript_gdf_customer        – List/Record (Customer)    – e.g. 37 Amazon Seller Central
 *   custscript_gdf_sales_channel   – List/Record (Custom List) – e.g. AMC - Amazon B2C Consumer
 *   custscript_gdf_from_warehouse  – List/Record (Location)    – e.g. Woburn DC
 *   custscript_gdf_to_warehouse    – List/Record (Location)    – e.g. Amazon Consignment
 *
 * Version History:
 * 1.0  2026-05-12  Anand Yadav   Initial version
 */

define(['N/record', 'N/runtime', 'N/log'], (record, runtime, log) => {

        // ─── Constants ────────────────────────────────────────────────────────────
        const SO_STATUS_PENDING_FULFILLMENT = 'Pending Fulfillment';

        const FIELD = {
                SO_STATUS          : 'status',
                SO_CUSTOMER        : 'entity',
                SO_SALES_CHANNEL   : 'saleschannel', // Sales Channel (Native)
                SO_WAREHOUSE       : 'location',
                SO_RELATED_TRANS   : 'custbody_gdf_linkedtransaction',
                SO_TRAN_ID         : 'tranid',

                TO_RELATED_TRANS   : 'custbody_gdf_linkedtransaction',
                TO_FROM_LOCATION   : 'location',
                TO_TO_LOCATION     : 'transferlocation',
                TO_DATE            : 'trandate',
                TO_MEMO            : 'memo',
        };

        // ─── Entry Points ─────────────────────────────────────────────────────────

        /**
         * afterSubmit – fires after the SO record is saved.
         * @param {Object} context
         */
        const afterSubmit = (context) => {
                try {
                        // Only act on CREATE or APPROVE
                        const { UserEventType } = context;
                        log.debug('context.type', context.type);
                        if (
                            context.type !== context.UserEventType.CREATE &&
                            context.type !== context.UserEventType.APPROVE
                        ) return;

                        const newRec = record.load({
                                type: record.Type.SALES_ORDER,
                                id: context.newRecord.id,
                                isDynamic: true
                        })

                        // ── 1. Validate status ──────────────────────────────────────────
                        const newStatus = newRec.getValue({fieldId: FIELD.SO_STATUS});

                        // Must be Pending Fulfillment now
                        if (newStatus !== SO_STATUS_PENDING_FULFILLMENT) return;

                        // ── 2. Load script parameters ───────────────────────────────────
                        const scriptParams = _getScriptParams();

                        // ── 3. Validate SO fields against parameters ────────────────────
                        const soCustomer     = String(newRec.getValue(FIELD.SO_CUSTOMER)      || '');
                        const soSalesChannel = String(newRec.getValue(FIELD.SO_SALES_CHANNEL) || '');
                        const soWarehouse    = String(newRec.getValue(FIELD.SO_WAREHOUSE)     || '');

                        if (soCustomer     !== scriptParams.customer)     return;
                        if (soSalesChannel !== scriptParams.salesChannel) return;
                        if (soWarehouse    !== scriptParams.fromWarehouse) return;

                        // ── 4. Guard: skip if a Transfer Order already exists ───────────
                        const existingRelated = newRec.getValue(FIELD.SO_RELATED_TRANS);
                        if (existingRelated) {
                                log.audit('GDF_UE_CreateTransferOrder', `SO ${newRec.id} already has Linked Transaction set – skipping.`);
                                return;
                        }

                        // ── 5. Create the Transfer Order ────────────────────────────────
                        const toId = _createTransferOrder(newRec, scriptParams);

                        newRec.setValue({fieldId: FIELD.SO_RELATED_TRANS, value: toId});

                        const soIdSave = newRec.save();
                        log.audit('GDF_UE_CreateTransferOrder', `Success – SO ${soIdSave} → TO ${toId}`);

                } catch (e) {
                        log.error('GDF_UE_CreateTransferOrder | afterSubmit ERROR', e.message + '\n' + e.stack);
                }
        };

        // ─── Private Helpers ──────────────────────────────────────────────────────

        /**
         * Read and return the four deployment parameters.
         * @returns {{ customer: string, salesChannel: string, fromWarehouse: string, toWarehouse: string }}
         */
        const _getScriptParams = () => {
                const script = runtime.getCurrentScript();
                return {
                        customer     : String(script.getParameter({ name: 'custscript_gdf_customer'       }) || ''),
                        salesChannel : String(script.getParameter({ name: 'custscript_gdf_sales_channel'  }) || ''),
                        fromWarehouse: String(script.getParameter({ name: 'custscript_gdf_from_warehouse' }) || ''),
                        toWarehouse  : String(script.getParameter({ name: 'custscript_gdf_to_warehouse'   }) || ''),
                };
        };

        /**
         * Build and save a Transfer Order from a qualifying Sales Order.
         * @param {record.Record} soRec       – the SO newRecord from context
         * @param {Object}        params      – script parameters
         * @returns {number}                  – internal ID of the created TO
         */
        const _createTransferOrder = (soRec, params) => {
                const soTranId = soRec.getValue(FIELD.SO_TRAN_ID);
                const soInternalId = soRec.id;
                const soDate   = soRec.getValue('trandate');          // Date object

                const toRec = record.create({ type: record.Type.TRANSFER_ORDER, isDynamic: true });

                // Header fields
                toRec.setValue({ fieldId: FIELD.TO_FROM_LOCATION, value: params.fromWarehouse });
                toRec.setValue({ fieldId: FIELD.TO_TO_LOCATION,   value: params.toWarehouse  });
                toRec.setValue({ fieldId: FIELD.TO_DATE,          value: soDate              });
                toRec.setValue({ fieldId: FIELD.TO_MEMO,          value: `Auto-created from SO ${soTranId}` });
                toRec.setValue({ fieldId: FIELD.TO_RELATED_TRANS, value: soInternalId            });

                // Copy all item lines from the SO
                const lineCount = soRec.getLineCount({ sublistId: 'item' });

                for (let i = 0; i < lineCount; i++) {
                        const itemId  = soRec.getSublistValue({ sublistId: 'item', fieldId: 'item',     line: i });
                        const qty     = soRec.getSublistValue({ sublistId: 'item', fieldId: 'quantity', line: i });

                        // Skip non-inventory / description lines
                        if (!itemId || !qty || Number(qty) <= 0) continue;

                        toRec.selectNewLine({ sublistId: 'item' });
                        toRec.setCurrentSublistValue({ sublistId: 'item', fieldId: 'item',     value: itemId });
                        toRec.setCurrentSublistValue({ sublistId: 'item', fieldId: 'quantity', value: qty    });
                        toRec.commitLine({ sublistId: 'item' });
                }

                const toId = toRec.save({ enableSourcing: true, ignoreMandatoryFields: false });
                return toId;
        };

        // ─── Exports ──────────────────────────────────────────────────────────────
        return { afterSubmit };
});