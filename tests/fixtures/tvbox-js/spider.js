import { Spider, req } from 'catvod';
import cheerio from 'assets://js/lib/cheerio.min.js';
import CryptoJS from 'assets://js/vendor/crypto-js.js';

// Original network fixture: the film metadata exercises matching; the media is
// Big Buck Bunny. This is never counted as public TVBox source playback.
export default class extends Spider {
  async init(ext) {
    this.host = JSON.parse(ext).host;
    const reply = await req(this.host + '/init.txt');
    if (reply.content.trim() !== 'panda-tvbox-fixture') throw Error('init');
  }

  searchContent(keyword) {
    const reply = req(this.host + '/search.html');
    const $ = cheerio.load(reply.content);
    if (CryptoJS.MD5('abc').toString() !== '900150983cd24fb0d6963f7d28e17f72') throw Error('MD5');
    const cipher = CryptoJS.AES.encrypt('三体', 'fixture password').toString();
    if (CryptoJS.AES.decrypt(cipher, 'fixture password').toString(CryptoJS.enc.Utf8) !== '三体') throw Error('AES');
    if (base64Decode(base64Encode('中文')) !== '中文') throw Error('base64');
    return { list: [{ vod_id: $('a').attr('data-id'), vod_name: keyword,
      vod_year: 2023, type_name: '电视剧', vod_remarks: '第1集' }] };
  }

  detailContent(ids) {
    if (ids[0] !== 'opaque-fixture-item') throw Error('detail id');
    return { list: [{ vod_id: ids[0], vod_name: '三体', vod_year: 2023,
      type_name: '电视剧', vod_play_from: 'fixture', vod_play_url: '第1集$opaque-play-token' }] };
  }

  playerContent(flag, id) {
    if (flag !== 'fixture' || id !== 'opaque-play-token') throw Error('player arguments');
    return { url: 'https://storage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4',
      type: 'mp4', parse: 0, header: { 'X-Fixture-Parser': 'js' } };
  }
}
