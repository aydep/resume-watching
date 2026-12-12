/*
 * Lampa plugin: «Продолжить просмотр»
 * Добавляет на главный экран ряд с тем, что вы смотрели:
 *   - серия не досмотрена  -> эта же серия
 *   - серия досмотрена     -> следующая серия
 *   - фильм не досмотрен   -> фильм
 * По нажатию открывает карточку и сразу запускает онлайн-источник
 * на нужной серии (если не получилось — просто подсвечивает её).
 *
 * Данные берутся из внутреннего таймлайна Лампы (localStorage, file_view*).
 */
(function () {
    'use strict';

    if (window.plugin_resume_row) return;
    window.plugin_resume_row = true;

    var DONE_PERCENT = 90;   // с этого процента серия считается досмотренной
    var MIN_PERCENT  = 3;    // меньше этого — случайный запуск, не показываем
    var MAX_ITEMS    = 20;
    var MAX_AGE_DAYS = 120;  // старше — не показываем
    var ROW_TITLE    = 'Продолжить просмотр';

    var pending = null;      // {id, season, episode, tries}

    /* ---------- данные таймлайна ---------- */

    // key вида tv_123 / movie_456 (см. Timeline.link). Источники кроме tmdb/cub пропускаем.
    function parseKey(key) {
        var m = /^(tv|movie)_(\d+)$/.exec(key || '');
        return m ? { method: m[1], id: parseInt(m[2], 10) } : null;
    }

    function readTimeline() {
        var name = Lampa.Timeline && Lampa.Timeline.filename ? Lampa.Timeline.filename() : 'file_view';
        var all  = Lampa.Storage.get(name, {}) || {};
        var list = [];
        var minTs = Date.now() - MAX_AGE_DAYS * 864e5;

        Object.keys(all).forEach(function (hash) {
            var r = all[hash];
            if (!r || typeof r !== 'object' || !r.card || !r.updated) return;
            if (r.updated < minTs) return;
            list.push(r);
        });

        return list;
    }

    // последняя запись по каждой карточке
    function latestPerCard(list) {
        var map = {};
        list.forEach(function (r) {
            var cur = map[r.card];
            if (!cur) return (map[r.card] = r);
            if (r.updated > cur.updated) map[r.card] = r;
        });
        return Object.keys(map).map(function (k) { return map[k]; })
            .sort(function (a, b) { return b.updated - a.updated; });
    }

    /* ---------- вычисление цели ---------- */

    function tmdb(path, ok, fail) {
        Lampa.Api.sources.tmdb.get(path, {}, ok, fail || function () { ok(null); });
    }

    function aired(json, season, episode) {
        var last = json.last_episode_to_air;
        if (!last) return true;
        if (season < last.season_number) return true;
        return season === last.season_number && episode <= last.episode_number;
    }

    // -> {card, season, episode, percent} | null
    function resolve(rec, done) {
        var k = parseKey(rec.card);
        if (!k) return done(null);

        if (k.method === 'movie') {
            if (rec.percent >= DONE_PERCENT || rec.percent < MIN_PERCENT) return done(null);
            return tmdb('movie/' + k.id, function (json) {
                done(json ? { card: json, percent: rec.percent } : null);
            });
        }

        tmdb('tv/' + k.id, function (json) {
            if (!json || !json.seasons) return done(null);

            var season = parseInt(rec.season, 10);
            var ep     = parseInt(rec.episode, 10);
            var pct    = rec.percent || 0;

            if (pct < MIN_PERCENT && pct < DONE_PERCENT) return done(null);

            if (pct >= DONE_PERCENT) {
                var s = json.seasons.filter(function (x) { return x.season_number === season; })[0];
                ep += 1;
                pct = 0;
                if (!s || ep > s.episode_count) {
                    // следующий сезон
                    var next = json.seasons.filter(function (x) {
                        return x.season_number === season + 1 && x.episode_count > 0;
                    })[0];
                    if (!next) return done(null);   // сериал досмотрен
                    season = next.season_number;
                    ep = 1;
                }
            }

            if (!aired(json, season, ep)) return done(null); // следующая серия ещё не вышла

            done({ card: json, season: season, episode: ep, percent: pct });
        });
    }

    function build(callback) {
        var recs = latestPerCard(readTimeline()).slice(0, MAX_ITEMS * 2);
        var out = [], left = recs.length;
        if (!left) return callback([]);

        recs.forEach(function (rec, i) {
            resolve(rec, function (res) {
                if (res) {
                    res.card.source = 'tmdb';
                    res.card.__resume = { season: res.season, episode: res.episode, percent: res.percent };
                    out[i] = res.card;
                }
                if (--left === 0) callback(out.filter(Boolean).slice(0, MAX_ITEMS));
            });
        });
    }

    /* ---------- ряд на главном экране ---------- */

    function addRow() {
        if (!Lampa.ContentRows || !Lampa.ContentRows.add) {
            console.log('[resume] ContentRows недоступен: нужна более новая Лампа');
            return;
        }

        Lampa.ContentRows.add({
            name: 'resume_row',
            title: ROW_TITLE,
            index: 0,
            screen: ['main'],
            call: function () {
                return function (call) {
                    build(function (results) {
                        if (!results.length) return call({ results: [] });
                        call({ title: ROW_TITLE, results: results, total_pages: 1, page: 1 });
                    });
                };
            }
        });
    }

    /* ---------- запуск по нажатию ---------- */

    // карточка нажата в нашем ряду -> запоминаем, что нужно запустить
    function watchClicks() {
        $(document).on('hover:enter', '.card', function (e) {
            var el = e.currentTarget;
            var data = el.card_data || ($(el).data && $(el).data('card'));
            var r = data && data.__resume;
            if (!r) return;

            pending = { id: data.id, season: r.season, episode: r.episode, tries: 0 };
            if (r.season) Lampa.Noty.show('S' + r.season + ' · серия ' + r.episode);
        });
    }

    // карточка открылась -> жмём «Онлайн»
    function watchFull() {
        Lampa.Listener.follow('full', function (e) {
            if (e.type !== 'complite' || !pending) return;
            if (!e.data || !e.data.movie || e.data.movie.id !== pending.id) return;

            setTimeout(function () {
                var btn = e.object.activity.render().find('.view--online').eq(0);
                if (btn.length) btn.trigger('hover:enter');
                else pending = null; // нет онлайн-плагина — остаёмся на карточке
            }, 300);
        });
    }

    // Ждём появления списка серий и нажимаем нужную.
    function pollEpisodes() {
        setInterval(function () {
            if (!pending) return;

            var act = Lampa.Activity.active();
            if (!act || act.component !== 'online') return;

            if (++pending.tries > 60) { pending = null; return; } // ~30 сек

            var items = act.activity.render().find('.online.selector.video--stream');
            if (!items.length) return;

            var p = pending;
            var target = null;

            if (p.season) {
                items.each(function () {
                    var t = $(this).find('.online__title').text();
                    var m = /S\s*(\d+)\D+?(\d+)/i.exec(t);
                    if (m && +m[1] === p.season && +m[2] === p.episode) { target = this; return false; }
                });
                // плагин показывает только выбранный сезон; если нужной серии нет — не запускаем наугад
                if (!target) {
                    if (p.tries > 8) { Lampa.Noty.show('Серия S' + p.season + 'E' + p.episode + ' не найдена в списке'); pending = null; }
                    return;
                }
            } else {
                target = items.get(0); // фильм: первый вариант
            }

            pending = null;
            $(target).trigger('hover:enter');
        }, 500);
    }

    /* ---------- старт ---------- */

    function start() {
        addRow();
        watchClicks();
        watchFull();
        pollEpisodes();
    }

    if (window.appready) start();
    else Lampa.Listener.follow('app', function (e) { if (e.type === 'ready') start(); });
})();
