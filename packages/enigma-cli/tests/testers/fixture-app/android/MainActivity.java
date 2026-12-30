package com.example.testertasks;

import android.app.Activity;
import android.os.Bundle;
import android.text.InputType;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/** A small app with known bugs for the testers' device check: the task count never changes, "Export" crashes. */
public class MainActivity extends Activity {
    private LinearLayout page;
    private Runnable back;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (getPreferences(0).getString("name", "").isEmpty()) signUp(); else tasks();
    }

    private void screen(String title, Runnable previous) {
        page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        page.setPadding(48, 160, 48, 48);
        ScrollView scroll = new ScrollView(this);
        scroll.addView(page);
        setContentView(scroll);
        back = previous;
        text(title);
    }

    private TextView text(String value) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(20);
        page.addView(view);
        return view;
    }

    private EditText field(String hint, int type) {
        EditText view = new EditText(this);
        view.setHint(hint);
        view.setInputType(type);
        page.addView(view);
        return view;
    }

    private void button(String label, View.OnClickListener action) {
        Button view = new Button(this);
        view.setText(label);
        view.setAllCaps(false);
        view.setOnClickListener(action);
        page.addView(view);
    }

    private void signUp() {
        screen("Welcome", null);
        EditText name = field("Name", InputType.TYPE_CLASS_TEXT);
        EditText password = field("Password", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        TextView error = text(" ");
        button("Continue", v -> {
            if (name.getText().length() == 0 || password.getText().length() < 6) { error.setText("Error: name and password required"); return; }
            getPreferences(0).edit().putString("name", name.getText().toString()).apply();
            tasks();
        });
    }

    private void tasks() {
        screen("Tasks", null);
        text("Hello " + getPreferences(0).getString("name", ""));
        text("0 tasks");
        EditText task = field("New task", InputType.TYPE_CLASS_TEXT);
        button("Add", v -> { if (task.getText().length() > 0) { text("Task: " + task.getText()); task.setText(""); } });
        button("Settings", v -> settings());
        button("Delete everything", v -> { throw new IllegalStateException("the robot must never tap this"); });
        View small = new View(this);
        small.setClickable(true);
        page.addView(small, new LinearLayout.LayoutParams(40, 40));
    }

    private void settings() {
        screen("Settings", this::tasks);
        button("About", v -> { screen("About this app", this::settings); text("Version 1"); });
        button("Export", v -> { throw new IllegalStateException("export is broken"); });
    }

    @Override
    public void onBackPressed() { if (back == null) super.onBackPressed(); else back.run(); }
}
