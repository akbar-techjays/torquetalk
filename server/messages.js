// Customer message templates. Sent text is fixed in code so amounts and names are never invented by the model.

const rupees = (n) => `₹${Math.round(n).toLocaleString('en-IN')}`;

const T = {
  consent: {
    ta: (c) => `வணக்கம் ${c.owner}, உங்கள் ${c.model} (${c.number}) வண்டியில் ${c.item} தேவைப்படுகிறது. கூடுதல் செலவு ${rupees(c.amount)}. ஒப்புதல் தர "சரி" என பதில் அனுப்பவும். – ${c.shop}`,
    en: (c) => `Hello ${c.owner}, your ${c.model} (${c.number}) needs ${c.item}. Extra cost ${rupees(c.amount)}. Reply "OK" to approve. – ${c.shop}`,
    hi: (c) => `नमस्ते ${c.owner}, आपकी ${c.model} (${c.number}) में ${c.item} की ज़रूरत है। अतिरिक्त खर्च ${rupees(c.amount)}। मंज़ूरी के लिए "हाँ" भेजें। – ${c.shop}`,
  },
  ordered: {
    ta: (c) => `வணக்கம் ${c.owner}, ${c.item} இப்போது ஸ்டாக்கில் இல்லை. ஆர்டர் செய்துள்ளோம், சுமார் ${c.days} நாளில் வரும். – ${c.shop}`,
    en: (c) => `Hello ${c.owner}, ${c.item} is out of stock. We have ordered it; expected in about ${c.days} days. – ${c.shop}`,
    hi: (c) => `नमस्ते ${c.owner}, ${c.item} अभी स्टॉक में नहीं है। ऑर्डर कर दिया है, लगभग ${c.days} दिन में आएगा। – ${c.shop}`,
  },
  ready: {
    ta: (c) => `வணக்கம் ${c.owner}, உங்கள் ${c.model} (${c.number}) சர்வீஸ் முடிந்து தயாராக உள்ளது. மொத்த தொகை ${rupees(c.total)}. – ${c.shop}`,
    en: (c) => `Hello ${c.owner}, your ${c.model} (${c.number}) is serviced and ready. Total ${rupees(c.total)}. – ${c.shop}`,
    hi: (c) => `नमस्ते ${c.owner}, आपकी ${c.model} (${c.number}) सर्विस होकर तैयार है। कुल राशि ${rupees(c.total)}। – ${c.shop}`,
  },
  closed: {
    ta: (c) => `நன்றி ${c.owner}! ${rupees(c.total)} (${c.payment}) பெற்றுக்கொண்டோம். அடுத்த சர்வீஸ்: ${c.nextDue}. – ${c.shop}`,
    en: (c) => `Thank you ${c.owner}! Received ${rupees(c.total)} by ${c.payment}. Next service due: ${c.nextDue}. – ${c.shop}`,
    hi: (c) => `धन्यवाद ${c.owner}! ${rupees(c.total)} (${c.payment}) प्राप्त हुआ। अगली सर्विस: ${c.nextDue}। – ${c.shop}`,
  },
};

export function customerMessage(kind, lang, ctx) {
  const tpl = T[kind]?.[lang] || T[kind]?.en;
  return tpl ? tpl(ctx) : '';
}

export { rupees };
