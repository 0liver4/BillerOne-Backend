import { Router, Request, Response } from "express";
import "dotenv/config";
import { supabase } from "../../db";

const router = Router();

const ISO_BASE_URL = process.env.ISO_BASE_URL!;
const ISO_USERNAME = process.env.ISO_USERNAME!;
const ISO_PASSWORD = process.env.ISO_PASSWORD!;

const FACT_ACCOUNT_ID_DEBIT = process.env.FACT_ACCOUNT_ID_DEBIT || "13";
const FACT_ACCOUNT_ID_CREDIT = process.env.FACT_ACCOUNT_ID_CREDIT || "6";
const FACT_MOVEMENT_TYPE_DEBIT = process.env.FACT_MOVEMENT_TYPE_DEBIT || "DB";
const FACT_MOVEMENT_TYPE_CREDIT =
  process.env.FACT_MOVEMENT_TYPE_CREDIT || "CR";
const AUXILIARY_ID = process.env.AUXILIARY_ID || "3";

let cachedToken: string | null = null;
let tokenExpiresAt = 0;

async function loginAndGetToken(): Promise<string> {
  const now = Date.now();

  if (cachedToken && now < tokenExpiresAt) return cachedToken;

  const resp = await fetch(`${ISO_BASE_URL}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: ISO_USERNAME,
      password: ISO_PASSWORD,
    }),
  });

  if (!resp.ok) {
    throw new Error("Error autenticando contra ISO Backend");
  }

  const data = (await resp.json()) as any;

  const token = data?.data?.token;
  if (!token) throw new Error("No se recibió token del ISO Backend");

  cachedToken = token;
  tokenExpiresAt = now + 10 * 60 * 1000; 

  return token;
}

function todayISODate(): string {
  const d = new Date();
  return d.toISOString().split("T")[0];
}

async function crearMovimiento(
  accountId: string,
  movementType: string,
  amount: number,
  period?: string,
  description?: string
) {
  const now = new Date();
  const defaultPeriod = `${now.getFullYear()}-${String(
    now.getMonth() + 1
  ).padStart(2, "0")}`;

  const finalPeriod = period || defaultPeriod;

  const finalDescription =
    description ||
    `Asiento de Facturacion correspondiente al periodo ${finalPeriod}`;

  const body = {
    description: finalDescription,
    accountId,
    movementType,
    amount: amount.toString(),
    entryDate: todayISODate(),
  };

  const token = await loginAndGetToken();

  const resp = await fetch(`${ISO_BASE_URL}/api/v1/accounting-entries`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const msg = await resp.text();
    throw new Error(`Error enviando asiento: ${msg}`);
  }

  const data = await resp.json();
  return data;
}

async function guardarHistorialAsiento(params: {
  facturaId: number | null;
  amount: number;
  period: string;
  description?: string;
  isoDebitEntryId?: number | null;
  isoCreditEntryId?: number | null;
  status: "OK" | "ERROR";
  errorMessage?: string | null;
}) {
  const {
    facturaId,
    amount,
    period,
    description,
    isoDebitEntryId,
    isoCreditEntryId,
    status,
    errorMessage,
  } = params;

  const { error } = await supabase.from("asientosfacturacion").insert([
    {
      facturaid: facturaId,
      amount,
      period,
      description: description || null,
      iso_debit_entry_id: isoDebitEntryId ?? null,
      iso_credit_entry_id: isoCreditEntryId ?? null,
      status,
      error_message: errorMessage || null,
    },
  ]);

  if (error) {
    console.error("Error guardando historial de asiento:", error);
  }
}

router.use((req, res, next) => {
  if (
    req.method === "POST" &&
    req.headers["content-type"] !== "application/json"
  ) {
    return res
      .status(400)
      .json({ error: "Content-Type debe ser 'application/json'" });
  }
  next();
});

router.post(
  "/facturacion",
  async (req: Request, res: Response): Promise<void> => {
    const { amount, period, description, invoiceId } = req.body;

    if (!amount || isNaN(Number(amount))) {
      res.status(400).json({
        isOk: false,
        message: "El campo 'amount' es obligatorio y debe ser numérico.",
      });
      return;
    }

    const numericAmount = Number(amount);

    const now = new Date();
    const defaultPeriod = `${now.getFullYear()}-${String(
      now.getMonth() + 1
    ).padStart(2, "0")}`;
    const finalPeriod = period || defaultPeriod;

    try {
      
      const [debitMovement, creditMovement] = await Promise.all([
        crearMovimiento(
          FACT_ACCOUNT_ID_DEBIT,
          FACT_MOVEMENT_TYPE_DEBIT,
          numericAmount,
          finalPeriod,
          description
        ),
        crearMovimiento(
          FACT_ACCOUNT_ID_CREDIT,
          FACT_MOVEMENT_TYPE_CREDIT,
          numericAmount,
          finalPeriod,
          description
        ),
      ]);

      try {
        await guardarHistorialAsiento({
          facturaId: invoiceId ? Number(invoiceId) : null,
          amount: numericAmount,
          period: finalPeriod,
          description,
          isoDebitEntryId: (debitMovement as any)?.id ?? null,
          isoCreditEntryId: (creditMovement as any)?.id ?? null,
          status: "OK",
          errorMessage: null,
        });
      } catch (e) {
        console.error("Error guardando historial de asiento (OK):", e);
      }

      res.status(201).json({
        isOk: true,
        message:
          "Asiento de facturación enviado al ISO Backend correctamente.",
        data: {
          debit: debitMovement,
          credit: creditMovement,
          accounts: {
            debitAccountId: FACT_ACCOUNT_ID_DEBIT,
            creditAccountId: FACT_ACCOUNT_ID_CREDIT,
          },
          movementTypes: {
            debit: FACT_MOVEMENT_TYPE_DEBIT,
            credit: FACT_MOVEMENT_TYPE_CREDIT,
          },
          auxiliaryId: AUXILIARY_ID,
        },
      });
    } catch (error: any) {
      console.error("ERROR ASIENTOS:", error);

      try {
        await guardarHistorialAsiento({
          facturaId: invoiceId ? Number(invoiceId) : null,
          amount: numericAmount,
          period: finalPeriod,
          description,
          isoDebitEntryId: null,
          isoCreditEntryId: null,
          status: "ERROR",
          errorMessage: error.message || String(error),
        });
      } catch (e) {
        console.error("Error guardando historial de asiento (ERROR):", e);
      }

      res.status(500).json({
        isOk: false,
        message: "Error al enviar el asiento.",
        error: error.message,
      });
    }
  }
);

router.get(
  "/historial",
  async (_req: Request, res: Response): Promise<void> => {
    try {
      const { data, error } = await supabase
        .from("asientosfacturacion")
        .select("*")
        .order("created_at", { ascending: false });

      if (error) {
        console.error("Error Supabase en GET /api/asientos/historial:", error);
        res.status(500).json({
          isOk: false,
          message: "Error al obtener historial de asientos.",
        });
        return;
      }

      res.status(200).json(data || []);
    } catch (error: any) {
      console.error("ERROR GET /api/asientos/historial:", error);
      res.status(500).json({
        isOk: false,
        message: "Error interno al obtener historial de asientos.",
        error: error.message,
      });
    }
  }
);

export default router;
