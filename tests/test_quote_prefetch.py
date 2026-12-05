import asyncio
import time
import unittest
from collections import OrderedDict
from concurrent.futures import Future, ThreadPoolExecutor
from threading import Event
from unittest.mock import patch

import market


TICKERS = ('AAPL', '0PFUND')
CURRENCIES = ['USD', 'SEK']
BASE = 'SEK'
QUOTES = {
    'AAPL': {'price': 42, 'source': 'fixture', 'as_of': 'fixture'},
    '0PFUND': {'price': 21, 'source': 'fixture', 'as_of': 'fixture'},
}
RESULT = (QUOTES, {}, ({'USD': 10, 'SEK': 1}, []))


class QuotePrefetchTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        for name, value in {
            '_quote_prefetches': OrderedDict(),
            '_next_quote_prefetch': 0.0,
            '_QUOTE_PREFETCH_ACTIVE_SECONDS': 600,
            '_QUOTE_TTL': 30,
            '_SPOT_FX_TTL': 300,
            '_fg_active': 0,
        }.items():
            self.enterContext(patch.object(market, name, value))
        self.trading = self.enterContext(patch.object(market, '_nse_trading_window', return_value=True))

    def watch(self, user='owner'):
        market.watch_refresh_quotes(user, TICKERS, CURRENCIES, BASE)
        return market._quote_prefetches[user]

    def reuse(self, user='owner', tickers=TICKERS, currencies=CURRENCIES, base=BASE):
        return market.reuse_prefetched_quotes(user, tickers, currencies, base)

    def complete(self, watch, result=RESULT, age=0):
        with patch.object(market, '_get_latest_prices_impl', return_value=result) as fetch:
            market._prefetch_quotes(watch, True, Future(), time.monotonic() - age)
            fetch.assert_called_once_with(list(TICKERS), currencies=CURRENCIES, base=BASE, prefetch=True)

    def test_completed_result_reused_within_quote_ttl(self):
        self.complete(self.watch())
        self.assertEqual(self.reuse(), (RESULT, 'prefetched'))

    def test_expired_result_cannot_extend_existing_ttl(self):
        self.complete(self.watch(), age=31)
        self.assertEqual(self.reuse(), (None, 'direct'))

    def test_changed_selection_does_not_reuse_previous_result(self):
        watch = self.watch()
        self.complete(watch)
        self.assertEqual(self.reuse(tickers=('MSFT',), base='USD'), (None, 'direct'))
        self.assertIsNot(market._quote_prefetches['owner'], watch)

    def test_other_account_and_nse_session_cannot_reuse_result(self):
        self.complete(self.watch())
        self.assertEqual(self.reuse(user='other'), (None, 'direct'))
        self.trading.return_value = False
        self.assertEqual(self.reuse(), (None, 'direct'))

    def test_outage_stays_on_direct_path_and_backs_off(self):
        watch = self.watch()
        self.complete(watch, ({}, {'AAPL': 'unavailable'}, None))
        self.assertGreater(watch.next_at - time.monotonic(), 50)
        self.assertEqual(self.reuse(), (None, 'direct'))

    def test_partial_result_still_allows_immediate_retry(self):
        partial = ({'AAPL': QUOTES['AAPL']}, {'0PFUND': 'unavailable'}, RESULT[2])
        self.complete(self.watch(), partial)
        self.assertEqual(self.reuse(), (partial, 'prefetched'))
        self.assertEqual(self.reuse(), (None, 'direct'))

    def test_join_in_flight_without_duplicate_fetch(self):
        watch = self.watch()
        pending = Future()
        watch.pending = (True, pending)
        waiter_started = Event()
        real_result = pending.result

        def wait_for_result():
            waiter_started.set()
            return real_result(timeout=2)

        with patch.object(pending, 'result', side_effect=wait_for_result):
            with ThreadPoolExecutor(max_workers=1) as pool:
                waiter = pool.submit(self.reuse)
                self.assertTrue(waiter_started.wait(2))
                pending.set_result(market._QuoteSnapshot(True, time.monotonic() + 30, RESULT))
                self.assertEqual(waiter.result(timeout=2), (RESULT, 'joined'))

    async def test_scheduler_warms_only_active_interests(self):
        expired = self.watch('expired')
        expired.active_until = time.monotonic() - 1
        self.watch()
        complete = asyncio.Event()
        loop = asyncio.get_running_loop()
        prefetch = market._prefetch_quotes

        def signal_completed(*args):
            prefetch(*args)
            loop.call_soon_threadsafe(complete.set)

        with (
            patch.object(market, '_get_latest_prices_impl', return_value=RESULT) as fetch,
            patch.object(market, '_prefetch_quotes', side_effect=signal_completed),
        ):
            scheduler = asyncio.create_task(market.prefetch_active_quotes())
            try:
                await asyncio.wait_for(complete.wait(), timeout=5)
                fetch.assert_called_once()
                self.assertNotIn('expired', market._quote_prefetches)
                self.assertEqual(self.reuse(), (RESULT, 'prefetched'))
            finally:
                scheduler.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await scheduler


if __name__ == '__main__':
    unittest.main()
