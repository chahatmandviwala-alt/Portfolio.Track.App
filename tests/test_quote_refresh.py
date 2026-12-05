import time
import unittest
from concurrent.futures import Future
from datetime import date
from threading import Event
from unittest.mock import Mock, patch

import market


def quote(price):
    return {'price': price, 'source': 'fixture', 'as_of': 'fixture'}


class QuoteRefreshTests(unittest.TestCase):
    def setUp(self):
        for name, value in {
            '_quote_rows': market.OrderedDict(),
            '_yahoo_crumb_state': None,
            '_yahoo_crumb_block_until': float('inf'),
            '_v7_block_until': 0.0,
            '_PREFER_NSE': False,
            '_NSE_OFFICIAL_CLOSE': False,
            '_nse_eod_block_until': 0.0,
            '_QUOTE_BATCH_HEAD_START': 0.01,
        }.items():
            self.enterContext(patch.object(market, name, value))

    def test_slow_v7_overlaps_fund_fallback_and_keeps_v7_quotes(self):
        chart_started = Event()

        def batch(_):
            self.assertTrue(chart_started.wait(2), 'fund fallback must start while v7 is in flight')
            return {'AAPL': quote(10), '0PFUND1': quote(11)}

        def chart(ticker):
            chart_started.set()
            return quote(12)

        with (
            patch.object(market, '_yahoo_crumb_state', (time.monotonic() + 60, 'crumb', {})),
            patch.object(market, '_fetch_yahoo_batch', side_effect=batch),
            patch.object(market, '_fetch_yahoo_latest', side_effect=chart) as latest,
        ):
            quotes, errors = market.get_latest_prices(['AAPL', '0PFUND1', '0PFUND2'])
            self.assertEqual(quotes, {'AAPL': quote(10), '0PFUND1': quote(11), '0PFUND2': quote(12)})
            self.assertFalse(errors)
            self.assertIn(('0PFUND2',), [call.args for call in latest.call_args_list])

    def test_fast_complete_v7_does_not_send_chart_requests(self):
        expected = {'AAPL': quote(10), '0PFUND': quote(11)}
        with (
            patch.object(market, '_QUOTE_BATCH_HEAD_START', 2),
            patch.object(market, '_yahoo_crumb_state', (time.monotonic() + 60, 'crumb', {})),
            patch.object(market, '_fetch_yahoo_batch', return_value=expected),
            patch.object(market, '_fetch_yahoo_latest') as latest,
        ):
            self.assertEqual(market.get_latest_prices(list(expected)), (expected, {}))
            latest.assert_not_called()

    def test_fx_runs_while_a_missing_stock_quote_is_pending(self):
        fx_started = Event()

        def chart(ticker):
            if not fx_started.wait(2):
                raise AssertionError('stock chart fallback blocked FX')
            return quote(42)

        def spot(currencies, base, *, force, preloaded_quotes):
            fx_started.set()
            self.assertTrue(force)
            self.assertEqual(preloaded_quotes, {'USDSEK=X': quote(10)})
            return {'USD': 10.0}, []

        with (
            patch.object(market, '_fetch_yahoo_spark_batch', return_value={'USDSEK=X': quote(10)}),
            patch.object(market, '_fetch_yahoo_latest', side_effect=chart),
            patch.object(market, 'spot_rates', side_effect=spot),
        ):
            result = market.get_refresh_quotes_and_fx(['AAPL'], ['USD'], 'SEK')
            self.assertEqual(result, ({'AAPL': quote(42)}, {}, ({'USD': 10.0}, [])))

    def test_ready_official_nse_close_avoids_chart_fallback(self):
        close = Future()
        close.set_result((date(2026, 12, 4), {'INFY': 1500}))
        with (
            patch.object(market, '_NSE_OFFICIAL_CLOSE', True),
            patch.object(market, '_nse_trading_window', return_value=False),
            patch.object(market, '_cached_nse_eod', return_value=(None, {})),
            patch.object(market, '_submit_io', return_value=close) as submit,
            patch.object(market, '_fetch_yahoo_latest') as latest,
        ):
            quotes, errors = market.get_latest_prices(['INFY.NS'])
            self.assertEqual(quotes['INFY.NS'], {
                'price': 1500, 'source': 'NSE official closing price (EOD)', 'as_of': '2026-12-04',
            })
            self.assertFalse(errors)
            submit.assert_called_once()
            latest.assert_not_called()

    def test_warm_crumb_read_does_not_wait_for_proactive_renewal(self):
        with patch.object(market, '_yahoo_crumb_state', (time.monotonic() + 60, 'crumb', {})):
            result = Future()

            def read():
                result.set_result(market._get_yahoo_crumb())

            with market._yahoo_crumb_lock:
                market._coord_pool.submit(read)
                self.assertEqual(result.result(timeout=2), ('crumb', {}))

    def test_spark_reads_both_response_shapes(self):
        payloads = (
            {'AAPL': {'timestamp': [10, 20], 'close': [42.123456789, None]}},
            {'spark': {'result': [{'symbol': 'AAPL', 'response': [{
                'timestamp': [10, 20], 'indicators': {'quote': [{'close': [42.123456789, None]}]},
            }]}]}},
        )
        for payload in payloads:
            with self.subTest(payload=payload):
                response = Mock(status_code=200)
                response.json.return_value = payload
                with patch.object(market, '_http', return_value=Mock(get=Mock(return_value=response))):
                    quotes = market._fetch_yahoo_spark_batch(['AAPL', 'MSFT', '0PFUND'])
                self.assertEqual(quotes, {'AAPL': {
                    'price': 42.12345679, 'source': 'Yahoo Finance intraday',
                    'as_of': '1970-01-01T00:00:20+00:00',
                }})


if __name__ == '__main__':
    unittest.main()
