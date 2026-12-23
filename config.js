// DriftNote public configuration. These values are PUBLIC by design (safe to commit):
// the publishable key only allows what the database's Row Level Security permits,
// and DriftNote only allows the signed-in owner to touch their own notes.
// Never put the service role key, secret keys or NOTES_API_KEY here.
(function (root) {
  var config = {
    SUPABASE_URL: 'https://vctxpuljpjyxchoebdqw.supabase.co',
    SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_2c7-abQi8hV-04Q3dTXM-A_dSWtqWxH',
    WEB_APP_URL: 'https://itabro8048.github.io/DriftNote/',
    VAPID_PUBLIC_KEY: 'BHgpKYbn9Y3F84SNmxp9Xp7bleuwncTTUgpOtVQRuWBCBuD74N1K8v1AvDsimW_is8FQxbMB0VREveiYqV5AF_8'
  };
  if (typeof module === 'object' && module.exports) module.exports = config;
  else root.DRIFTNOTE_CONFIG = config;
})(this);
