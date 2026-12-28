defmodule KaoiroServer.VisibleTextTest do
  use ExUnit.Case, async: true
  import KaoiroServer.VisibleText

  # Default_Ignorable_Code_Point in DerivedCoreProperties-15.0.0.txt
  @ignorable [0xAD, 0x34F, 0x61C, 0x115F..0x1160, 0x17B4..0x17B5, 0x180B..0x180F] ++
               [0x200B..0x200F, 0x202A..0x202E, 0x2060..0x206F, 0x3164, 0xFE00..0xFE0F] ++
               [0xFEFF, 0xFFA0, 0xFFF0..0xFFF8, 0x1BCA0..0x1BCA3, 0x1D173..0x1D17A] ++
               [0xE0000..0xE0FFF]

  test "blank code points are the ignorable ones, white space, controls and U+2800" do
    ignorable = Enum.flat_map(@ignorable, &if(is_integer(&1), do: [&1], else: Enum.to_list(&1)))
    assert length(ignorable) == 4_174

    listed =
      MapSet.new(ignorable ++ [0x2800] ++ Enum.to_list(0..0x1F) ++ Enum.to_list(0x7F..0x9F))

    wrong =
      for c <- Enum.concat(0..0xD7FF, 0xE000..0x10FFFF),
          expected = [c in listed or String.trim(<<c::utf8>>) == ""],
          expected != [blank?(<<c::utf8>>)],
          do: c

    assert wrong == []
  end

  test "one visible character is enough, on any line" do
    assert blank?("")
    assert blank?("\u200B \n\u3164\u2800")

    for text <- ["👩\u200D💻", "\u3099", "\u200Ba", "\u2800\n\n.", <<255>>] do
      refute blank?(text)
    end
  end

  test "only whole blank values are emptied, at any depth" do
    given = %{"a" => "\u200B", "b" => [%{"c" => "\u3164", "d" => " x\u200B "}], "e" => 1}
    expected = %{"a" => "", "b" => [%{"c" => "", "d" => " x\u200B "}], "e" => 1}
    assert empty_blanks(given) == expected
    assert empty_blanks(nil) == nil
  end
end
