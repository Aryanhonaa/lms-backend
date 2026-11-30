import type { Request, Response } from "express";
import { auditService } from "../services/audit.service";
import { sendSuccess } from "../utils/api-response";
import { routeParam } from "../utils/route-param";

function sendRangedFile(
  req: Request,
  res: Response,
  file: { buffer: Buffer; fileName: string; mimeType: string; sizeBytes?: number },
) {
  const total = file.sizeBytes ?? file.buffer.length;
  const range = req.headers.range;
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Content-Type", file.mimeType || "application/octet-stream");
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(file.fileName)}"`);
  res.setHeader("Cache-Control", "private, max-age=0, no-store");

  if (!range) {
    res.setHeader("Content-Length", total);
    res.status(200).send(file.buffer);
    return;
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match) {
    res.status(416).setHeader("Content-Range", `bytes */${total}`).end();
    return;
  }
  const start = match[1] ? Number(match[1]) : 0;
  const end = match[2] ? Number(match[2]) : total - 1;
  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
    res.status(416).setHeader("Content-Range", `bytes */${total}`).end();
    return;
  }
  const safeEnd = Math.min(end, total - 1);
  const chunk = file.buffer.subarray(start, safeEnd + 1);
  res.status(206);
  res.setHeader("Content-Range", `bytes ${start}-${safeEnd}/${total}`);
  res.setHeader("Content-Length", chunk.length);
  res.send(chunk);
}

export const auditController = {
  async listBatches(req: Request, res: Response) {
    sendSuccess(res, await auditService.listBatches(req.user!));
  },

  async listBatchTrainees(req: Request, res: Response) {
    sendSuccess(res, await auditService.listBatchTrainees(req.user!, routeParam(req, "batchId")));
  },

  async list(req: Request, res: Response) {
    sendSuccess(res, await auditService.list(req.user!, req.query));
  },

  async get(req: Request, res: Response) {
    sendSuccess(res, await auditService.get(req.user!, routeParam(req, "auditId")));
  },

  async traineeSummary(req: Request, res: Response) {
    const batchId = typeof req.query.batchId === "string" ? req.query.batchId : "";
    if (!batchId) {
      sendSuccess(res, { summary: { total: 0, callCount: 0, chatCount: 0, averageScore: null, trend: [] }, audits: [] });
      return;
    }
    sendSuccess(res, await auditService.traineeSummary(req.user!, routeParam(req, "traineeId"), batchId));
  },

  async create(req: Request, res: Response) {
    sendSuccess(res, await auditService.create(req.user!, req.body, req.files), 201);
  },

  async update(req: Request, res: Response) {
    sendSuccess(res, await auditService.update(req.user!, routeParam(req, "auditId"), req.body));
  },

  async remove(req: Request, res: Response) {
    sendSuccess(res, await auditService.remove(req.user!, routeParam(req, "auditId")));
  },

  async downloadAttachment(req: Request, res: Response) {
    const file = await auditService.getAttachment(req.user!, routeParam(req, "attachmentId"));
    sendRangedFile(req, res, file);
  },
};
