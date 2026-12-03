"""Tests de la unión ficha ↔ Planilla COBRANZA (asignar_zonas).

Correr desde esta carpeta: python -m unittest test_extract
"""
import unittest

from extract import asignar_zonas


def credito(nombre, tipo="SALE", ctas=10, imp=1000, saldo=5000):
    return {"nombre": nombre, "tipo": tipo, "ctas": ctas, "imp": imp, "saldo": saldo}


def fila(n, nombre, zona, tipo="SALE", ctas=10, imp=1000, saldo=5000):
    return {"fila": n, "nombre": nombre, "zona": zona, "clave": (tipo, ctas, imp, saldo)}


class AsignarZonasTest(unittest.TestCase):
    def test_une_por_numeros_y_desempata_por_nombre(self):
        creditos = [credito("juan perez"), credito("maria gomez")]
        maestro = [fila(3, "MARIA GOMEZ", "PALMA"), fila(4, "JUAN PEREZ", "BICHY")]

        sin_zona, a_revisar, sin_ficha = asignar_zonas(creditos, maestro)

        self.assertEqual([c["zona"] for c in creditos], ["BICHY", "PALMA"])
        self.assertEqual([c["fila_excel"] for c in creditos], [4, 3])
        self.assertEqual((sin_zona, a_revisar, sin_ficha), ([], [], []))

    def test_no_cruza_prestamo_con_venta_de_la_misma_persona(self):
        creditos = [credito("juan perez", tipo="LOAN"), credito("juan perez", tipo="SALE")]
        maestro = [fila(3, "JUAN PEREZ", "BICHY", tipo="SALE"),
                   fila(4, "JUAN PEREZ", "GASTON", tipo="LOAN")]

        asignar_zonas(creditos, maestro)

        self.assertEqual([c["fila_excel"] for c in creditos], [4, 3])

    def test_redondea_importe_y_saldo_de_la_ficha(self):
        creditos = [credito("juan perez", imp=1000.4, saldo=4999.6)]
        maestro = [fila(3, "JUAN PEREZ", "BICHY")]

        sin_zona, _, _ = asignar_zonas(creditos, maestro)

        self.assertEqual(sin_zona, [])
        self.assertEqual(creditos[0]["zona"], "BICHY")

    def test_segunda_pasada_toma_la_unica_fila_libre_y_la_manda_a_revisar(self):
        creditos = [credito("carlos flores lavarropa")]
        maestro = [fila(3, "LAURA GYM LAVA", "JULIAN")]

        sin_zona, a_revisar, sin_ficha = asignar_zonas(creditos, maestro)

        self.assertEqual(creditos[0]["zona"], "JULIAN")
        self.assertEqual(sin_zona, [])
        self.assertEqual(a_revisar, creditos)
        self.assertEqual(sin_ficha, [])

    def test_segunda_pasada_no_elige_si_hay_dos_filas_libres(self):
        creditos = [credito("carlos flores")]
        maestro = [fila(3, "LAURA GYM", "JULIAN"), fila(4, "PEDRO SOSA", "PALMA")]

        sin_zona, _, sin_ficha = asignar_zonas(creditos, maestro)

        self.assertEqual(sin_zona, creditos)
        self.assertEqual([m["fila"] for m in sin_ficha], [3, 4])

    def test_informa_las_filas_de_la_planilla_sin_ficha(self):
        creditos = [credito("juan perez")]
        maestro = [fila(3, "JUAN PEREZ", "BICHY"), fila(4, "ANA DIAZ", "PALMA", saldo=9000)]

        _, _, sin_ficha = asignar_zonas(creditos, maestro)

        self.assertEqual([m["fila"] for m in sin_ficha], [4])


if __name__ == "__main__":
    unittest.main()
