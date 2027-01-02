"use strict";
const people = [
  ["hisui", "Hisui", "Apprentice butler", "The booking form is ready. All the tests pass, too. I did rather well, if I may say so."],
  ["kuroe", "Kuroe", "Secretary", "The booking form is complete, and every test has passed. Please have a look."],
  ["kohaku", "Kohaku", "Veteran engineer", "Boss, the booking form is finished. All tests pass. Take a look?"],
  ["fuji", "Fuji", "Woman of letters", "The booking form is complete, and the tests all pass. Do have a look, won’t you?"],
  ["kogane", "Kogane", "Mediator", "The booking form is finished. The tests have all passed."],
  ["ao", "Ao", "Few words", "Booking form, done. Tests pass. Please check."],
  ["shirogane", "Shirogane", "Sharp-tongued partner", "Booking form’s done. Tests pass and all. Not bad for me, eh, partner?"],
  ["ruri", "Ruri", "Guide to the stars", "Traveller, the booking form is ready, and every test has passed. One leg of the journey is behind us."],
  ["moegi", "Moegi", "Haiku apprentice", "Master, the form is done. Every test has passed today. Wind in the young leaves."],
  ["momo", "Momo", "Life of the party", "The booking form is done! And every single test passed! I’m so happy!"],
  ["anzu", "Anzu", "Apprentice courier", "Delivery for you: one booking form, all tests passed. Please check the contents!"],
  ["hiiro", "Hiiro", "Junior engineer", "The booking form’s done! All the tests pass, too. Got a minute to look?"],
];
const sheet = document.getElementById("sheet");
const put = (id, text) => (document.getElementById(id).textContent = text);

function show([id, name, role, line]) {
  sheet.dataset.who = id;
  for (const img of sheet.querySelectorAll("img")) img.src = `img/f/${id}-${img.dataset.state}.webp`;
  put("v-name", name);
  put("v-role", role);
  put("v-line", `“${line}”`);
}

for (const person of people) {
  const [id, name] = person;
  const label = document.createElement("label");
  label.dataset.who = id;
  const input = Object.assign(document.createElement("input"), { type: "radio", name: "who", value: id, checked: id === "hisui" });
  input.addEventListener("change", () => show(person));
  const img = Object.assign(document.createElement("img"), { src: `img/f/${id}-head.webp`, alt: "", width: 168, height: 168 });
  const text = document.createElement("span");
  text.textContent = name;
  label.append(input, img, text);
  document.getElementById("people").append(label);
}
