"use strict";
const people = [
  ["hisui", "ひすい", "見習い執事", "予約フォーム、できましたよ、ご主人。試験も全部通ってます。ぼく、けっこう頑張ったと思うんですけど"],
  ["kuroe", "クロエ", "秘書", "マスター、予約フォームが完成しました。試験も全て通っています。ご確認をお願いします"],
  ["kohaku", "こはく", "ベテラン技術者", "ボス、予約フォームが仕上がった。試験も全部通っている。見てもらえるか"],
  ["fuji", "ふじ", "才媛", "マスターさん、予約フォームが完成しましたわ。試験もすべて通っています。どうぞご覧ください"],
  ["kogane", "こがね", "調停役", "予約フォームが仕上がりました。試験もすべて通っています"],
  ["ao", "あお", "簡潔", "予約フォーム、できた。試験も全部通ってる。見てほしい"],
  ["shirogane", "しろがね", "口の悪い相方", "予約フォーム、終わったぜ。試験も全部通ってる。オレにしちゃ上出来だろ、相棒"],
  ["ruri", "るり", "星図の案内人", "旅人さん、予約フォームができました。試験も全部通りました。これでひと区切りですね"],
  ["moegi", "もえぎ", "俳諧の見習い", "お師匠、予約フォームができました。試験も全部通りました。若葉に風、です"],
  ["momo", "もも", "ムードメーカー", "予約フォーム、できたよ! 試験も全部通っちゃった! もも、すっごくうれしい!"],
  ["anzu", "あんず", "宅配の見習い", "依頼主さん、予約フォームのお届けです。試験も全部通っています。中身をお確かめください"],
  ["hiiro", "ひいろ", "後輩技術者", "先輩、予約フォームできたっす! 試験も全部通ってます。見てもらっていいっすか"],
];
const sheet = document.getElementById("sheet");
const put = (id, text) => (document.getElementById(id).textContent = text);

function show([id, name, role, line]) {
  sheet.dataset.who = id;
  for (const img of sheet.querySelectorAll("img")) img.src = `../img/f/${id}-${img.dataset.state}.webp`;
  put("v-name", name);
  put("v-role", role);
  put("v-line", `「${line}」`);
}

for (const person of people) {
  const [id, name] = person;
  const label = document.createElement("label");
  label.dataset.who = id;
  const input = Object.assign(document.createElement("input"), { type: "radio", name: "who", value: id, checked: id === "hisui" });
  input.addEventListener("change", () => show(person));
  const img = Object.assign(document.createElement("img"), { src: `../img/f/${id}-head.webp`, alt: "", width: 168, height: 168 });
  const text = document.createElement("span");
  text.textContent = name;
  label.append(input, img, text);
  document.getElementById("people").append(label);
}
