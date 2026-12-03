# -*- coding: utf-8 -*-
"""
Etapa 1 de la carga inicial — Extractor del Excel del cliente.

Lee la planilla operativa (COBRANZA ARTICULO ...xlsx) y genera en `migracion/`
(carpeta GITIGNORED, contiene datos personales).

Fuente: los créditos salen de las fichas de la pestaña CONTROL DE PAGOS (tipo,
producto, capital del préstamo en la Observación, fechas, plan, cuotas, importe,
pagado y saldo). La Planilla COBRANZA solo aporta la zona (cobrador), que las
fichas no traen; ver asignar_zonas.

  - zonas_revision.csv     → uniones ficha ↔ Planilla COBRANZA con nombre poco
                             parecido, y fichas sin zona (no se cargan)

  - datos.json             → estado normalizado listo para migrate.load.js
  - clientes_revision.csv  → deduplicación propuesta de clientes (revisa el cliente)
  - excluidos_usd.csv      → operaciones en dólares excluidas (confirma el cliente)
  - anomalias.csv          → filas que requieren decisión humana
  - dni_asignados.csv      → mapeo cliente/usuario → DNI sintético
  - tasas_a_definir.csv    → combos frecuencia×cuotas reales para que el cliente
                             complete las tasas de operaciones nuevas

NO toca ninguna base de datos. Ver docs/plan-carga-inicial-produccion.md.

Uso:
    python src/scripts/migracion/extract.py "C:/ruta/COBRANZA ARTICULO 07-07-2026.xlsx"
"""
import csv
import json
import math
import re
import sys
import unicodedata
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta
from difflib import SequenceMatcher
from pathlib import Path

try:
    import openpyxl
except ImportError:
    sys.exit("Falta openpyxl. Instalar con: pip install openpyxl")

# Consola Windows (cp1252) no soporta todos los caracteres del reporte.
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

# ── Configuración ────────────────────────────────────────────────────────────
DNI_CLIENTES_DESDE = 99_000_001  # fuera del rango de DNIs argentinos reales
DNI_USUARIOS_DESDE = 99_999_001
UMBRAL_USD = 5_000               # cuota < $5.000 → operación en USD sin etiquetar
MARCA_MIGRACION = "[MIGRACION 2026-07]"
# Un usuario operativo por ZONA DE COBRANZA real del Excel (se derivan de los
# créditos, no de una lista fija). Las planillas solo se generan para
# COLLECTOR/SELLER_COLLECTOR (collections.service valida el rol), por eso
# Samuel — que además es ADMIN en producción — necesita esta cuenta operativa
# SEPARADA de la de admin (su DNI real ya lo usa el admin → DNI sintético).
# Tadeo y Leandro NO son zonas de cobranza → no se crean acá; sus cuentas
# ADMIN de producción no se tocan.
ROL_OPERATIVO = "SELLER_COLLECTOR"  # definido por el cliente: rol mixto para todos

DIAS_SEMANA = {
    "lunes": 1, "martes": 2, "miercoles": 3, "miércoles": 3,
    "jueves": 4, "viernes": 5, "sabado": 6, "sábado": 6, "domingo": 0,
}

SALIDA = Path(__file__).resolve().parents[3] / "migracion"


# ── Helpers ──────────────────────────────────────────────────────────────────
def normalizar(texto):
    """Mayúsculas, sin tildes, espacios colapsados."""
    if texto is None:
        return ""
    s = str(texto).strip().upper()
    s = unicodedata.normalize("NFD", s)
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    return re.sub(r"\s+", " ", s)


def nombre_base(nombre_norm):
    """Quita sufijo numérico de créditos repetidos: 'BELEN QUIROGA 2' → 'BELEN QUIROGA'."""
    return re.sub(r"\s+\d{1,2}$", "", nombre_norm)


def a_titulo(texto):
    """'CARO QUIRINO' → 'Caro Quirino' (nombre presentable)."""
    return " ".join(w.capitalize() for w in normalizar(texto).split())


def num(valor):
    """Convierte celda a float; None si no es numérica."""
    if valor is None:
        return None
    if isinstance(valor, (int, float)):
        return float(valor)
    try:
        return float(str(valor).replace(",", ".").strip())
    except ValueError:
        return None


def ctas_de_celda(valor):
    """CTAS puede venir como número o como fecha-artefacto de Excel
    (ej. datetime(1900,1,24) = serial 24 → 24 cuotas). Para seriales < 60 la
    época correcta es 1899-12-31 (bug del 29/02/1900 de Excel)."""
    if isinstance(valor, datetime):
        epoca = datetime(1899, 12, 31) if valor < datetime(1900, 3, 1) else datetime(1899, 12, 30)
        return (valor - epoca).days
    n = num(valor)
    return int(n) if n is not None else None


def fecha_iso(valor):
    if isinstance(valor, datetime):
        return valor.date().isoformat()
    return None


# ── Capital desde la Observación de CONTROL DE PAGOS ─────────────────────────
# El capital viene en taquigrafía: "300MIL"=300.000, "1,370MILL"=1.370.000, y
# a veces "1,5MIL" son millones. Se desambigua la magnitud con el Total (que YA
# incluye interés): el capital financiado tiene que caer entre ~35% y ~97% del
# Total, así se descarta la interpretación equivocada (regla del cliente).
BANDA_CAPITAL = (0.35, 0.97)


def _bases_posibles(txt):
    """Lecturas numéricas posibles de la taquigrafía capturada.

    El separador es ambiguo y la planilla NO es consistente: en '1,370MILL' la
    coma separa miles (1370), pero en '1,2MILL' y '1,5MIL' actúa como decimal
    (1,2 y 1,5 millones). Lo mismo pasa con el punto ('1.6MIL' = 1,6). En vez de
    fijar una convención que rompería la mitad de los casos, se devuelven las dos
    lecturas y decide la banda contra el Total, igual que con mil/millón.
    """
    sep = "," if "," in txt else ("." if "." in txt else None)
    if sep is None:
        return [float(txt)]
    sin_sep = float(txt.replace(sep, ""))          # separador de miles: 1,370 → 1370
    decimal = float(txt.replace(sep, "."))         # decimal:            1,370 → 1.37
    return [decimal, sin_sep] if decimal != sin_sep else [decimal]


def parse_capital(obs, total):
    """Lee el capital de la Observación y desambigua mil/millón contra el Total.
    @returns (capital|None, flag) con flag ∈ ok|ambiguo|fuera_banda|sin_numero|
    sin_obs|sin_total|sin_ficha — para el CSV de revisión."""
    if obs is None or str(obs).strip() == "":
        return None, "sin_obs"
    if isinstance(obs, (int, float)):
        cands = [float(obs)]
    else:
        s = normalizar(obs)
        m = re.search(r"(\d+(?:[.,]\d+)?)\s*(MILL|MIL)?", s.replace("REF", ""))
        if not m:
            return None, "sin_numero"
        bases = _bases_posibles(m.group(1))
        mag = m.group(2)
        if mag == "MILL":
            factores = (1_000_000, 1_000)
        elif mag == "MIL":
            factores = (1_000, 1_000_000)
        else:
            factores = (1_000, 1_000_000, 1)
        cands = [b * f for f in factores for b in bases]
    if not total:
        return None, "sin_total"
    lo, hi = BANDA_CAPITAL
    # Sin duplicados: las dos lecturas del separador pueden dar el MISMO número
    # (1,370MILL = 1,37 millones = 1370 mil) y eso no es ambigüedad real.
    inband = list(dict.fromkeys(c for c in cands if lo * total <= c <= hi * total))
    if not inband:
        return None, "fuera_banda"
    return round(inband[0], 2), ("ambiguo" if len(inband) > 1 else "ok")


# ── Lectura de fichas (CONTROL DE PAGOS) — fuente de los créditos ───────────
# Cada ficha es un bloque fijo que arranca en "NOMBRE:". Etiquetas en la
# columna A (PRODUCTO:, OBSERVACION:, F.ENTREGA, TOTAL:, PLAN DE PAGO:), una
# fila resumen con "CTAS" en la columna B (producto | CTAS | ctas | IMP | imp |
# - | pagado | saldo | plan | zona) y los pagos en 3 grupos de columnas
# (N°, monto, fecha). La zona de la fila resumen es una fórmula rota (#REF! o
# vacía) y el Vendedor está vacío: la zona se toma de la Planilla COBRANZA.
def leer_fichas(wb):
    """Devuelve la lista de fichas de CONTROL DE PAGOS, en orden de la hoja."""
    ws = wb["CONTROL DE PAGOS"]
    filas = list(ws.iter_rows(min_row=1, max_row=ws.max_row, max_col=13, values_only=True))
    inicios = [i for i, r in enumerate(filas) if normalizar(r[0]) == "NOMBRE:"]

    fichas = []
    for k, ini in enumerate(inicios):
        fin = inicios[k + 1] if k + 1 < len(inicios) else len(filas)
        bloque = filas[ini:fin]
        f = {
            "fila": ini + 1,
            "nombre": str(bloque[0][1]).strip() if bloque[0][1] is not None else "",
            "producto": "", "obs": None, "f_entrega": None, "f_inicio": None,
            "total": None, "plan": None, "resumen": None, "pagos": 0,
        }
        for j, r in enumerate(bloque):
            etiqueta = normalizar(r[0])
            if etiqueta == "PRODUCTO:":
                f["producto"] = str(r[1]).strip() if r[1] is not None else ""
            elif etiqueta == "OBSERVACION:":
                f["obs"] = r[1]  # préstamo: capital ("1000000", "300MIL", "3M")
            elif etiqueta == "F.ENTREGA" and j + 1 < len(bloque):
                f["f_entrega"] = fecha_iso(bloque[j + 1][0])
                f["f_inicio"] = fecha_iso(bloque[j + 1][1])
            elif etiqueta == "TOTAL:":
                f["total"] = num(r[1])
            elif etiqueta == "PLAN DE PAGO:":
                f["plan"] = r[1]
            if normalizar(r[1]) == "CTAS" and f["resumen"] is None:
                f["resumen"] = {"fila": ini + j + 1, "ctas": ctas_de_celda(r[2]), "imp": num(r[4]),
                                "pagado": num(r[6]), "saldo": num(r[7]), "plan": r[8]}
            if j > 0:
                for b in (4, 7, 10):
                    if isinstance(r[b + 1], (int, float)) and r[b + 2] is not None:
                        f["pagos"] += 1
        fichas.append(f)
    return fichas


def es_prestamo(producto):
    return normalizar(producto).startswith("PRESTAMO")


def frecuencia_de_plan(plan):
    """(frecuencia, dia_pago, proximo_venc) según PLAN DE PAGO, o None si es ilegible.
    Fecha → mensual (próximo vencimiento; pasada = mora); día de semana → semanal."""
    if isinstance(plan, datetime):
        return "MONTHLY", None, fecha_iso(plan)
    p = normalizar(plan).lower()
    if p in DIAS_SEMANA:
        return "WEEKLY", str(plan).strip().lower(), None
    if "diar" in p:
        return "DAILY", None, None
    if "quincen" in p:
        return "BIWEEKLY", None, None
    return None


def construir_creditos(fichas):
    """Arma los créditos a cargar desde las fichas. Excluye USD y saldados, y
    deja en anomalías lo que necesita decisión humana."""
    creditos, excluidos, anomalias = [], [], []
    for f in fichas:
        rs = f["resumen"] or {}
        ctas, imp = rs.get("ctas"), rs.get("imp")
        pagado, saldo = rs.get("pagado") or 0.0, rs.get("saldo") or 0.0
        base = {
            "fila_ficha": f["fila"],
            "nombre": f["nombre"],
            "producto": f["producto"],
            "ctas": ctas,
            "imp": imp,
            "pagado": pagado,
            "saldo": saldo,
        }

        # ── exclusión USD: producto u observación en dólares, o cuota imposible en pesos ──
        if ("USD" in normalizar(f["producto"]) or "USD" in normalizar(f["obs"])
                or (imp is not None and imp < UMBRAL_USD)):
            excluidos.append(base)
            continue

        if ctas is None or imp is None:
            anomalias.append((f["fila"], f["nombre"], f"CTAS o IMP ilegible en la ficha (ctas={ctas!r}, imp={imp!r})"))
            continue
        if abs(ctas * imp - (pagado + saldo)) > 1:
            anomalias.append((f["fila"], f["nombre"],
                              f"CTASxIMP={ctas * imp:.0f} != PAGADO+SALDO={pagado + saldo:.0f}"))
            continue
        if saldo == 0:
            anomalias.append((f["fila"], f["nombre"], "SALDO=0 (ya saldado — no se carga, decisión §6.5)"))
            continue

        plan = f["plan"] if f["plan"] not in (None, "") else rs.get("plan")
        freq = frecuencia_de_plan(plan)
        if freq is None:
            anomalias.append((f["fila"], f["nombre"], f"PLAN ilegible: {plan!r} (¿día de pago?) — bloqueante"))
            continue
        # Un día de semana manda aunque la ficha esté bajo MENSUALES: es semanal
        # (decisión del cliente, 2026-12-02).
        frecuencia, dia_pago, proximo_venc = freq

        cuotas_pagadas = math.floor(round(pagado / imp, 6))
        base.update({
            "tipo": "LOAN" if es_prestamo(f["producto"]) else "SALE",
            "frecuencia": frecuencia,
            "dia_pago": dia_pago,            # WEEKLY: lunes..sabado
            "proximo_venc": proximo_venc,    # MONTHLY: fecha (puede ser pasada = mora)
            "cuotas_pagadas": cuotas_pagadas,
            "resto_parcial": round(pagado - cuotas_pagadas * imp, 2),  # >0 → una cuota PARTIAL
            "f_entrega": f["f_entrega"],
            "f_inicio": f["f_inicio"],
            "pagos_historicos": f["pagos"],
        })

        # ancla del cronograma: F.INICIO (1ª cuota) o, si falta, F.ENTREGA
        base["ancla_fecha"] = f["f_inicio"] or f["f_entrega"]
        base["ancla_fuente"] = "F.INICIO" if f["f_inicio"] else ("F.ENTREGA" if f["f_entrega"] else None)

        # Capital: solo los préstamos lo traen (en la Observación). En las ventas
        # la Observación es texto ("ENTREGADA") y no hay capital → total, interés 0.
        total = round(ctas * imp, 2)  # total a devolver (con interés)
        if base["tipo"] == "LOAN":
            capital, flag = parse_capital(f["obs"], total)
        else:
            capital, flag = None, "venta"
        base["capital"] = capital
        base["capital_flag"] = flag
        base["total_amount"] = capital if capital else total
        base["interest_rate"] = round(total / capital - 1, 4) if capital else 0.0
        creditos.append(base)
    return creditos, excluidos, anomalias


# ── Zona desde la Planilla COBRANZA ──────────────────────────────────────────
# La única columna que las fichas no traen. Cada crédito se une con su fila de
# la Planilla COBRANZA por (tipo, cuotas, importe, saldo), que coinciden exacto
# entre las dos hojas, y el nombre solo desempata: entre hojas el cliente
# escribe distinto los nombres ("jesica torino" / "jesica torno") y unir por
# nombre llegó a atar un préstamo a la ficha de una venta de la misma persona.
UMBRAL_NOMBRE = 0.55   # por debajo, aunque coincidan los números, no se une
UMBRAL_REVISAR = 0.9   # unidos, pero con nombre poco parecido → zonas_revision.csv


def leer_zonas_maestro(wb):
    """Filas de la Planilla COBRANZA con su clave numérica y su zona."""
    ws = wb["Planilla COBRANZA"]
    filas = []
    for i, row in enumerate(ws.iter_rows(min_row=3, max_row=ws.max_row, max_col=12, values_only=True), 3):
        ctas, imp = ctas_de_celda(row[4]), num(row[6])
        if not row[0] or ctas is None or imp is None:
            continue
        producto = str(row[2]).strip() if row[2] is not None else ""
        filas.append({
            "fila": i, "nombre": str(row[0]).strip(), "zona": normalizar(row[1]),
            "clave": ("LOAN" if es_prestamo(producto) else "SALE", ctas, round(imp), round(num(row[9]) or 0)),
        })
    return filas


def parecido_nombre(a, b):
    """0..~1.6: similitud de texto + bonus por palabras (≥3 letras) en común."""
    a, b = normalizar(a), normalizar(b)
    comunes = {t for t in a.split() if len(t) >= 3} & {t for t in b.split() if len(t) >= 3}
    return SequenceMatcher(None, a, b).ratio() + 0.3 * len(comunes)


def asignar_zonas(creditos, maestro):
    """Asigna a cada crédito la zona de su fila de la Planilla COBRANZA (uno a
    uno, mejor parecido de nombre primero). Devuelve (sin_zona, a_revisar,
    sin_ficha): sin_ficha son las filas de la planilla que no tomó ninguna ficha."""
    por_clave = defaultdict(list)
    for m in maestro:
        por_clave[m["clave"]].append(m)
    pares = []
    for ci, c in enumerate(creditos):
        clave = (c["tipo"], c["ctas"], round(c["imp"]), round(c["saldo"]))
        for m in por_clave.get(clave, []):
            pares.append((parecido_nombre(c["nombre"], m["nombre"]), ci, m["fila"], m))
    pares.sort(key=lambda p: (-p[0], p[1], p[2]))
    usados_c, usados_m = set(), set()
    for score, ci, fila, m in pares:
        if score < UMBRAL_NOMBRE or ci in usados_c or fila in usados_m:
            continue
        usados_c.add(ci)
        usados_m.add(fila)
        c = creditos[ci]
        c["zona"], c["fila_excel"], c["nombre_planilla"] = m["zona"], fila, m["nombre"]
        c["parecido_nombre"] = round(score, 2)

    # Segunda pasada: el cliente confirmó que cada ficha es un crédito distinto y
    # se cargan todas. Una ficha sin pareja por nombre toma la fila con sus
    # mismos números que nadie usó, si es una sola (ej. "carlos flores
    # lavarropa" ↔ "laura gym lava"). Queda en zonas_revision.csv.
    for ci, c in enumerate(creditos):
        if ci in usados_c:
            continue
        clave = (c["tipo"], c["ctas"], round(c["imp"]), round(c["saldo"]))
        libres = [m for m in por_clave.get(clave, []) if m["fila"] not in usados_m]
        if len(libres) != 1:
            continue
        m = libres[0]
        usados_c.add(ci)
        usados_m.add(m["fila"])
        c["zona"], c["fila_excel"], c["nombre_planilla"] = m["zona"], m["fila"], m["nombre"]
        c["parecido_nombre"] = round(parecido_nombre(c["nombre"], m["nombre"]), 2)

    sin_zona = [c for c in creditos if "zona" not in c]
    a_revisar = [c for c in creditos if "zona" in c and c["parecido_nombre"] < UMBRAL_REVISAR]
    sin_ficha = [m for m in maestro if m["fila"] not in usados_m]
    return sin_zona, a_revisar, sin_ficha


# ── Catálogo (Hoja1) ─────────────────────────────────────────────────────────
def leer_catalogo(wb):
    """Catálogo de artículos (Hoja1). Localiza el encabezado ARTICULOS de forma
    DINÁMICA: entre snapshots el cliente movió las columnas de esta hoja
    (14-07 en col 7, 28-07 en col 8), así que anclar a una columna fija hacía
    que se leyeran 0 productos silenciosamente. A partir del encabezado:
    nombre | PRECIO/U (+1) | CANTIDAD (+2) | PRECIO TADEO (+3) |
    PRECIO LEANDRO (+4, = PRECIO FINAL → precio de lista §6.7)."""
    ws = wb["Hoja1"]
    col_art = fila_header = None
    for i, row in enumerate(ws.iter_rows(min_row=1, max_row=15, max_col=25, values_only=True), 1):
        for j, cell in enumerate(row):
            if normalizar(cell) == "ARTICULOS":  # primera ocurrencia = tabla principal
                col_art, fila_header = j, i      # j: 0-based → columna 1-based = j+1
                break
        if col_art is not None:
            break
    if col_art is None:
        print("   ⚠ Hoja1: no se encontró el encabezado 'ARTICULOS' — 0 productos")
        return []

    productos = []
    for row in ws.iter_rows(min_row=fila_header + 1, max_row=fila_header + 100,
                            min_col=col_art + 1, max_col=col_art + 5, values_only=True):
        nombre = row[0]
        if nombre is None or str(nombre).strip() == "":
            break  # fin del bloque contiguo de artículos
        costo, cantidad, precio_lista = num(row[1]), num(row[2]), num(row[4])
        productos.append({
            "nombre": a_titulo(nombre),
            "costo": round(costo) if costo else None,
            "stock": int(cantidad) if cantidad else 0,
            "precio_lista": round(precio_lista) if precio_lista else None,
        })
    return productos


# ── Armado de clientes + DNIs ────────────────────────────────────────────────
def armar_clientes(creditos):
    grupos = defaultdict(lambda: {"variantes": set(), "zonas": set(), "creditos": 0})
    for c in creditos:
        clave = nombre_base(normalizar(c["nombre"]))
        g = grupos[clave]
        g["variantes"].add(c["nombre"])
        g["zonas"].add(c["zona"])
        g["creditos"] += 1

    clientes, dni = [], DNI_CLIENTES_DESDE
    for clave in sorted(grupos):
        g = grupos[clave]
        clientes.append({
            "nombre": a_titulo(clave),
            "clave": clave,
            "dni": str(dni),
            "zona": sorted(g["zonas"])[0],
            "zonas": sorted(g["zonas"]),
            "variantes": sorted(g["variantes"]),
            "creditos": g["creditos"],
            "revisar": len(g["zonas"]) > 1,  # mismo nombre en 2 zonas: ¿2 personas?
        })
        dni += 1

    # referencia cliente en cada crédito
    dni_por_clave = {c["clave"]: c["dni"] for c in clientes}
    for c in creditos:
        c["cliente_dni"] = dni_por_clave[nombre_base(normalizar(c["nombre"]))]
    return clientes


def armar_usuarios(creditos):
    """Un usuario operativo por zona de cobranza presente en los créditos."""
    zonas = sorted({c["zona"] for c in creditos if c["zona"]})
    usuarios, dni = [], DNI_USUARIOS_DESDE
    for zona in zonas:
        usuarios.append({"nombre": a_titulo(zona), "usuario": zona.lower(),
                         "dni": str(dni), "rol": ROL_OPERATIVO})
        dni += 1
    return usuarios


# ── Salidas ──────────────────────────────────────────────────────────────────
def escribir_csv(ruta, encabezado, filas):
    with open(ruta, "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f, delimiter=";")
        w.writerow(encabezado)
        w.writerows(filas)


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    origen = Path(sys.argv[1])
    if not origen.exists():
        sys.exit(f"No existe el archivo: {origen}")

    print(f"Leyendo {origen.name} ...")
    wb = openpyxl.load_workbook(origen, data_only=True, read_only=True)

    fichas = leer_fichas(wb)
    creditos, excluidos, anomalias = construir_creditos(fichas)
    sin_zona, zonas_a_revisar, planilla_sin_ficha = asignar_zonas(creditos, leer_zonas_maestro(wb))
    for c in sin_zona:
        anomalias.append((c["fila_ficha"], c["nombre"],
                          "sin fila en la Planilla COBRANZA con mismas cuotas/importe/saldo → sin zona — bloqueante"))
    creditos = [c for c in creditos if "zona" in c]
    con_fecha = sum(1 for c in creditos if c["ancla_fecha"])
    con_capital = sum(1 for c in creditos if c["capital"])
    catalogo = leer_catalogo(wb)
    clientes = armar_clientes(creditos)
    usuarios = armar_usuarios(creditos)

    SALIDA.mkdir(exist_ok=True)

    # datos.json — insumo de migrate.load.js
    datos = {
        "meta": {
            "origen": origen.name,
            "generado": datetime.now().isoformat(timespec="seconds"),
            "marca": MARCA_MIGRACION,
            "totales": {
                "creditos": len(creditos),
                "clientes": len(clientes),
                "usuarios": len(usuarios),
                "productos_catalogo": len(catalogo),
                "excluidos_usd": len(excluidos),
                "anomalias": len(anomalias),
                "suma_saldo": round(sum(c["saldo"] for c in creditos), 2),
                "suma_capital": round(sum((c.get("capital") or c["total_amount"]) for c in creditos), 2),
                "creditos_con_fecha": con_fecha,
                "creditos_con_capital": con_capital,
            },
        },
        "usuarios": usuarios,
        "clientes": clientes,
        "productos": catalogo,
        "creditos": creditos,
    }
    with open(SALIDA / "datos.json", "w", encoding="utf-8") as f:
        json.dump(datos, f, ensure_ascii=False, indent=2)

    escribir_csv(SALIDA / "clientes_revision.csv",
                 ["nombre", "dni_asignado", "zonas", "creditos", "variantes_en_excel", "REVISAR"],
                 [[c["nombre"], c["dni"], " + ".join(c["zonas"]), c["creditos"],
                   " / ".join(c["variantes"]), "SI" if c["revisar"] else ""] for c in clientes])

    escribir_csv(SALIDA / "excluidos_usd.csv",
                 ["fila_control_pagos", "nombre", "producto", "ctas", "imp", "saldo", "motivo"],
                 [[e["fila_ficha"], e["nombre"], e["producto"], e["ctas"], e["imp"], e["saldo"],
                   "producto/observación en USD" if e["imp"] is None or e["imp"] >= UMBRAL_USD
                   else f"cuota < ${UMBRAL_USD} (USD sin etiquetar)"]
                  for e in excluidos])

    escribir_csv(SALIDA / "anomalias.csv",
                 ["fila_control_pagos", "nombre", "detalle"],
                 [list(a) for a in anomalias])

    escribir_csv(SALIDA / "zonas_revision.csv",
                 ["fila_control_pagos", "nombre_ficha", "fila_planilla", "nombre_planilla",
                  "zona", "parecido_nombre", "motivo"],
                 [[c["fila_ficha"], c["nombre"], c["fila_excel"], c["nombre_planilla"], c["zona"],
                   c["parecido_nombre"], "nombre poco parecido: confirmar que es el mismo crédito"]
                  for c in zonas_a_revisar] +
                 [[c["fila_ficha"], c["nombre"], "", "", "", "",
                   "sin fila en la Planilla COBRANZA: no se carga"] for c in sin_zona] +
                 [["", "", m["fila"], m["nombre"], m["zona"], "",
                   "fila de la Planilla COBRANZA sin ficha: su saldo no se carga"]
                  for m in planilla_sin_ficha])

    escribir_csv(SALIDA / "dni_asignados.csv",
                 ["tipo", "nombre", "dni_asignado"],
                 [["USUARIO", u["nombre"], u["dni"]] for u in usuarios] +
                 [["CLIENTE", c["nombre"], c["dni"]] for c in clientes])

    # Capital por crédito (Observación de la ficha, solo préstamos). flag
    # venta → las ventas no traen capital; otro flag != ok/ambiguo → préstamo
    # que cae a capital = total (interés 0): los que conviene que complete el cliente.
    escribir_csv(SALIDA / "capital_revision.csv",
                 ["fila_control_pagos", "fila_planilla", "nombre", "tipo", "ctas", "imp",
                  "total_a_devolver", "capital", "tasa_%", "flag"],
                 [[c["fila_ficha"], c["fila_excel"], c["nombre"], c["tipo"], c["ctas"], c["imp"],
                   round(c["ctas"] * c["imp"], 2), c.get("capital"),
                   round(c.get("interest_rate", 0) * 100, 1), c.get("capital_flag")]
                  for c in creditos])

    # Fecha ancla por crédito. fuente_fecha vacío → sin fecha real (el cronograma
    # cae al fallback desde la fecha de carga): a completar por el cliente.
    escribir_csv(SALIDA / "fechas_revision.csv",
                 ["fila_control_pagos", "fila_planilla", "nombre", "frecuencia", "cuotas",
                  "cuotas_pagadas", "ancla_fecha", "fuente_fecha", "dia_pago", "proximo_venc"],
                 [[c["fila_ficha"], c["fila_excel"], c["nombre"], c["frecuencia"], c["ctas"],
                   c["cuotas_pagadas"], c.get("ancla_fecha"), c.get("ancla_fuente"),
                   c.get("dia_pago"), c.get("proximo_venc")]
                  for c in creditos])

    # Separado por tipo: PRESTAMO → interest_rates (además necesita rango de
    # monto), VENTA → product_rates (además se define POR PRODUCTO). Los
    # créditos migrados no dependen de estas tasas; son para operar de ahí
    # en adelante.
    combos = Counter((c["tipo"], c["frecuencia"], c["ctas"]) for c in creditos)
    escribir_csv(SALIDA / "tasas_a_definir.csv",
                 ["destino", "frecuencia", "cuotas", "creditos_existentes",
                  "tasa_a_completar_por_cliente_%"],
                 [["PRESTAMOS (interest_rates)" if t == "LOAN" else "VENTAS (product_rates, por producto)",
                   f, ct, n, ""] for (t, f, ct), n in sorted(combos.items())])

    # ── Reporte ──
    t = datos["meta"]["totales"]
    freqs = Counter(c["frecuencia"] for c in creditos)
    tipos = Counter(c["tipo"] for c in creditos)
    print(f"""
── Extracción completa → {SALIDA} ──
  Créditos a cargar : {t['creditos']}  (LOAN {tipos.get('LOAN', 0)} / SALE {tipos.get('SALE', 0)})
  Por frecuencia    : {dict(freqs)}
  Clientes únicos   : {t['clientes']}  (DNIs desde {DNI_CLIENTES_DESDE})
  Usuarios          : {t['usuarios']}  (rol {ROL_OPERATIVO}, DNIs desde {DNI_USUARIOS_DESDE})
  Productos catálogo: {t['productos_catalogo']}
  Excluidos USD     : {t['excluidos_usd']}
  Anomalías         : {t['anomalias']}  ← revisar anomalias.csv
  Zona a revisar    : {len(zonas_a_revisar)} unidos con nombre poco parecido, {len(sin_zona)} sin zona, {len(planilla_sin_ficha)} filas de planilla sin ficha  ← zonas_revision.csv
  Con fecha de ancla: {t['creditos_con_fecha']} / {t['creditos']}  (F.INICIO/F.ENTREGA → cronograma real; ver fechas_revision.csv)
  Con capital real  : {t['creditos_con_capital']} / {t['creditos']}  (préstamos: {sum(1 for c in creditos if c['tipo'] == 'LOAN' and c['capital'])} / {tipos.get('LOAN', 0)}; ventas sin capital → interés 0; ver capital_revision.csv)
  SUMA SALDO        : ${t['suma_saldo']:,.0f}  ← verificar contra el sistema post-carga
  SUMA CAPITAL      : ${t['suma_capital']:,.0f}  (financiado, sin interés)
""")


if __name__ == "__main__":
    main()
