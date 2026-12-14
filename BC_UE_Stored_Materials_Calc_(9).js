/**
 * @NApiVersion 2.1
 * @NScriptType UserEventScript
 *
 * Maintains the Materials Presently Stored (MPS) running balance on Invoice
 * and Sales Order lines, based on the Current Portion Stored Material (CPSM)
 * field on Invoice lines.
 *
 * CPSM can be POSITIVE (adding to storage) or NEGATIVE (withdrawing from storage).
 * MPS for a line on an invoice = prior invoice's MPS for that line + CPSM on this invoice.
 *
 * After every save, the SO's MPS column is synced to the latest invoice's MPS values.
 */

define(['N/search', 'N/record', 'N/log', 'N/error'], function (search, record, log, error) {

const LINE_NUM = 'custcol_bc_proj_line_num';
const FLD_CPSM = 'custcol_bc_curr_portion_stored_mat';
const FLD_MPS  = 'custcol_bc_materials_present_stored';

/**
 * Get the latest mainline invoice ID for a given Sales Order.
 * Optionally exclude a specific invoice ID.
 *
 * @param {number|string} createdFrom - Sales Order internal ID
 * @param {number|string} [excludeId] - Invoice ID to exclude from the search
 * @returns {number} The latest invoice ID, or 0 if none found
 */
function findLatestMainlineInvId(createdFrom, excludeId) {
  const filters = [
    ['createdfrom', 'anyof', createdFrom],
    'AND', ['mainline', 'is', 'T']
  ];
  if (excludeId) {
    filters.push('AND', ['internalid', 'noneof', String(excludeId)]);
  }
  let latestId = 0;
  search.create({
    type: search.Type.INVOICE,
    filters,
    columns: [search.createColumn({ name: 'internalid', sort: search.Sort.DESC })]
  }).run().each(function (r) {
    latestId = +(r.getValue('internalid') || 0);
    return false;
  });
  return latestId;
}

/**
 * Build a map of line number -> MPS for an invoice.
 *
 * @param {number|string} invId - Invoice internal ID
 * @returns {object} Map keyed by line number with MPS values
 */
function getLineMpsMapForInvoice(invId) {
  if (!invId) return {};
  const map = {};
  search.create({
    type: 'transaction',
    filters: [
      ['internalid', 'anyof', String(invId)],
      'AND', ['mainline',  'is', 'F'],
      'AND', ['taxline',   'is', 'F'],
      'AND', ['shipping',  'is', 'F'],
      'AND', [LINE_NUM,    'isnotempty', '']
    ],
    columns: [LINE_NUM, FLD_MPS]
  }).run().each(function (r) {
    const ln  = r.getValue(LINE_NUM);
    const val = r.getValue(FLD_MPS);
    if (ln) map[ln] = +(val || 0);
    return true;
  });
  return map;
}

/**
 * Build a map of line number -> stored-material fields from a loaded record.
 *
 * @param {Record} rec - Invoice record
 * @returns {object} Map keyed by line number
 */
function getStoredMaterialLineMap(rec) {
  const map = {};
  const lineCount = rec.getLineCount({ sublistId: 'item' });

  for (let i = 0; i < lineCount; i++) {
    const lineNum = rec.getSublistValue({
      sublistId: 'item', fieldId: LINE_NUM, line: i
    });
    if (!lineNum) continue;

    map[lineNum] = {
      cpsm: +(rec.getSublistValue({
        sublistId: 'item', fieldId: FLD_CPSM, line: i
      }) || 0),
      mps: +(rec.getSublistValue({
        sublistId: 'item', fieldId: FLD_MPS, line: i
      }) || 0)
    };
  }

  return map;
}

/**
 * @param {number} a
 * @param {number} b
 */
function sameCurrencyAmount(a, b) {
  return Math.abs((+a || 0) - (+b || 0)) < 0.005;
}

/**
 * Throw if an edit to a non-latest invoice changes CPSM or MPS.
 *
 * @param {Record} oldRec
 * @param {Record} newRec
 */
function assertStoredMaterialsUnchanged(oldRec, newRec) {
  const oldMap = getStoredMaterialLineMap(oldRec);
  const newMap = getStoredMaterialLineMap(newRec);

  for (const lineNum in newMap) {
    const oldVals = oldMap[lineNum] || { cpsm: 0, mps: 0 };
    const newVals = newMap[lineNum];

    if (!sameCurrencyAmount(oldVals.cpsm, newVals.cpsm) ||
        !sameCurrencyAmount(oldVals.mps, newVals.mps)) {
      throw error.create({
        name: 'BC_STORED_MATERIALS_LOCKED',
        message: 'Stored-material fields can only be changed on the latest invoice for this Sales Order.',
        notifyOff: false
      });
    }
  }

  for (const lineNum in oldMap) {
    if (newMap[lineNum]) continue;
    if (!sameCurrencyAmount(oldMap[lineNum].cpsm, 0) ||
        !sameCurrencyAmount(oldMap[lineNum].mps, 0)) {
      throw error.create({
        name: 'BC_STORED_MATERIALS_LOCKED',
        message: 'Stored-material lines can only be removed from the latest invoice for this Sales Order.',
        notifyOff: false
      });
    }
  }
}

/**
 * Before Submit: recalculate MPS on this invoice's lines, or on DELETE,
 * roll the SO's MPS back to the latest remaining invoice.
 *
 * @param {object} context - User Event context
 */
function beforeSubmit(context) {
  try {
    const rec = context.newRecord;
    if (rec.type !== record.Type.INVOICE) return;

    // === DELETE: roll SO's MPS back to the latest remaining invoice ===
    if (context.type === context.UserEventType.DELETE) {
      const oldRec = context.oldRecord;
      if (!oldRec || oldRec.type !== record.Type.INVOICE) return;

      const createdFrom = oldRec.getValue({ fieldId: 'createdfrom' });
      if (!createdFrom) return;

      const latestRemainingId = findLatestMainlineInvId(createdFrom, oldRec.id);
      const latestMap = getLineMpsMapForInvoice(latestRemainingId);

      const so = record.load({
        type: record.Type.SALES_ORDER,
        id: createdFrom,
        isDynamic: false
      });
      const soLineCount = so.getLineCount({ sublistId: 'item' });
      for (let j = 0; j < soLineCount; j++) {
        const soLineNum = so.getSublistValue({
          sublistId: 'item', fieldId: LINE_NUM, line: j
        });
        if (soLineNum) {
          so.setSublistValue({
            sublistId: 'item', fieldId: FLD_MPS, line: j,
            value: latestMap[soLineNum] || 0
          });
        }
      }
      so.save({ ignoreMandatoryFields: true });
      return;
    }

    // === CREATE / EDIT: recalc MPS on this invoice's lines ===
    const createdFrom = rec.getValue({ fieldId: 'createdfrom' });
    if (!createdFrom) return;

    let currentId = 0;
    if (rec.id) currentId = parseInt(rec.id, 10);

    // If editing an older invoice (not the latest), do not recalc — only the
    // latest invoice owns the MPS chain.
    const isEdit = context.type === context.UserEventType.EDIT;
    if (isEdit && currentId) {
      const latestIdForSO = findLatestMainlineInvId(createdFrom);
      if (latestIdForSO && latestIdForSO !== currentId) {
        assertStoredMaterialsUnchanged(context.oldRecord, rec);
        return;
      }
    }

    // Find the prior invoice (latest before this one, if any)
    let latestPriorId;
    if (isEdit && currentId) {
      latestPriorId = findLatestMainlineInvId(createdFrom, currentId);
    } else {
      latestPriorId = findLatestMainlineInvId(createdFrom);
    }
    const priorMpsMap = getLineMpsMapForInvoice(latestPriorId);

    // Recalculate MPS for each line: MPS = priorMPS + CPSM
    const lineCount = rec.getLineCount({ sublistId: 'item' });
    for (let i = 0; i < lineCount; i++) {
      const lineNum = rec.getSublistValue({
        sublistId: 'item', fieldId: LINE_NUM, line: i
      });
      if (!lineNum) continue;

      const rawCpsm = rec.getSublistValue({
        sublistId: 'item', fieldId: FLD_CPSM, line: i
      });
      const cpsm = +(rawCpsm || 0);

      // Default blank CPSM to 0 so the field always has a value
      if (rawCpsm === '' || rawCpsm === null) {
        rec.setSublistValue({
          sublistId: 'item', fieldId: FLD_CPSM, line: i, value: 0
        });
      }

      const priorMps = +(priorMpsMap[lineNum] || 0);
      const mps = priorMps + cpsm;

      rec.setSublistValue({
        sublistId: 'item', fieldId: FLD_MPS, line: i, value: mps
      });
    }
  } catch (e) {
    log.debug('beforeSubmit error', e);
  }
}

/**
 * After Submit: sync the SO's MPS column to this invoice's MPS values,
 * but only if this is the latest invoice for the SO.
 *
 * @param {object} context - User Event context
 */
function afterSubmit(context) {
  if (context.type === context.UserEventType.DELETE) return;

  try {
    const rec = context.newRecord;
    if (rec.type !== record.Type.INVOICE) return;

    const createdFrom = rec.getValue('createdfrom');
    if (!createdFrom) return;

    const latestInvoiceId = findLatestMainlineInvId(createdFrom);
    if (parseInt(rec.id, 10) !== latestInvoiceId) return;

    const salesOrder = record.load({
      type: record.Type.SALES_ORDER,
      id: createdFrom,
      isDynamic: false
    });

    const invLineCount = rec.getLineCount({ sublistId: 'item' });
    const soLineCount  = salesOrder.getLineCount({ sublistId: 'item' });

    // Build map of line# -> MPS from this invoice
    const invMap = {};
    for (let i = 0; i < invLineCount; i++) {
      const invLineNum = rec.getSublistValue({
        sublistId: 'item', fieldId: LINE_NUM, line: i
      });
      if (invLineNum) {
        invMap[invLineNum] = +(rec.getSublistValue({
          sublistId: 'item', fieldId: FLD_MPS, line: i
        }) || 0);
      }
    }

    // Apply to SO lines
    for (let j = 0; j < soLineCount; j++) {
      const soLineNum = salesOrder.getSublistValue({
        sublistId: 'item', fieldId: LINE_NUM, line: j
      });
      if (soLineNum && Object.prototype.hasOwnProperty.call(invMap, soLineNum)) {
        salesOrder.setSublistValue({
          sublistId: 'item', fieldId: FLD_MPS, line: j,
          value: invMap[soLineNum]
        });
      }
    }

    salesOrder.save({ ignoreMandatoryFields: true });
  } catch (e) {
    log.debug('afterSubmit error', e);
  }
}

  return {
    beforeSubmit: beforeSubmit,
    afterSubmit: afterSubmit
  };
});
